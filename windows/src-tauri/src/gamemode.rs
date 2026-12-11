//! On-demand Windows game telemetry. Only the island can start a session.

use serde::Serialize;
use tauri::WebviewWindow;

#[cfg(windows)]
#[path = "gamemode/fps.rs"]
mod fps;
#[cfg(windows)]
#[path = "gamemode/metrics.rs"]
mod metrics;
#[cfg(windows)]
#[path = "gamemode/temperature.rs"]
mod temperature;

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    fps: Option<f64>,
    fps_source: Option<&'static str>,
    gpu_percent: Option<f64>,
    gpu_celsius: Option<f64>,
    cpu_percent: Option<f64>,
    cpu_celsius: Option<f64>,
    ram_gb: Option<f64>,
    ram_percent: Option<f64>,
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    enabled: bool,
    revision: u64,
    sample: u64,
    metrics: Metrics,
}

#[cfg(windows)]
mod service {
    use super::{metrics::Sampler, Snapshot};
    use std::sync::{mpsc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter, Manager};

    const INTERVAL: Duration = Duration::from_secs(1);
    const EVENT: &str = "game-mode-state";

    struct Worker {
        stop: mpsc::Sender<()>,
        thread: JoinHandle<()>,
    }

    static WORKER: Mutex<Option<Worker>> = Mutex::new(None);
    static SNAPSHOT: Mutex<Snapshot> = Mutex::new(Snapshot {
        enabled: false,
        revision: 0,
        sample: 0,
        metrics: super::Metrics {
            fps: None,
            fps_source: None,
            gpu_percent: None,
            gpu_celsius: None,
            cpu_percent: None,
            cpu_celsius: None,
            ram_gb: None,
            ram_percent: None,
        },
    });

    pub fn snapshot() -> Snapshot {
        *SNAPSHOT.lock().unwrap()
    }

    pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<Snapshot, &'static str> {
        // Serialize toggles, including the join, without holding the snapshot lock
        // while waiting for the sampler to release its handles.
        let mut worker = WORKER.lock().unwrap();
        let current = snapshot();
        if current.enabled == enabled {
            return Ok(current);
        }
        let next = Snapshot {
            enabled,
            revision: current.revision + 1,
            ..Default::default()
        };
        if enabled {
            let (stop, receiver) = mpsc::channel();
            let (ready, start) = mpsc::sync_channel(1);
            let app_handle = app.clone();
            let thread = thread::Builder::new()
                .name("coucou-game-metrics".into())
                .spawn(move || {
                    if start.recv().is_ok() {
                        collect(&app_handle, receiver, next.revision);
                    }
                })
                .map_err(|_| "gameModeUnavailable")?;
            *worker = Some(Worker { stop, thread });
            publish_mode(app, next);
            let _ = ready.send(());
        } else {
            publish_mode(app, next);
            if let Some(worker) = worker.take() {
                let _ = worker.stop.send(());
                let _ = worker.thread.join();
            }
        }
        Ok(next)
    }

    fn publish_mode(app: &AppHandle, next: Snapshot) {
        *SNAPSHOT.lock().unwrap() = next;
        let shared = app.state::<crate::Shared>();
        shared.gate.set_game_mode(next.enabled);
        crate::island::refresh_click_through(app, &shared.gate);
        let _ = app.emit_to(crate::island::WINDOW_LABEL, EVENT, next);
    }

    fn collect(app: &AppHandle, stop: mpsc::Receiver<()>, revision: u64) {
        let mut sampler = Sampler::new();
        let mut time = Instant::now();
        loop {
            let delay = INTERVAL.checked_sub(time.elapsed()).unwrap_or(INTERVAL);
            if !matches!(
                stop.recv_timeout(delay),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                break;
            }
            time = Instant::now();
            let metrics = sampler.sample();
            let outgoing = {
                let mut snapshot = SNAPSHOT.lock().unwrap();
                if snapshot.revision != revision {
                    break;
                }
                snapshot.metrics = metrics;
                snapshot.sample += 1;
                *snapshot
            };
            let _ = app.emit_to(crate::island::WINDOW_LABEL, EVENT, outgoing);
        }
    }
}

#[tauri::command]
pub fn game_mode_state(window: WebviewWindow) -> Snapshot {
    #[cfg(windows)]
    if window.label() == crate::island::WINDOW_LABEL {
        return service::snapshot();
    }
    let _ = window;
    Snapshot::default()
}

#[tauri::command]
pub async fn game_mode_set_enabled(
    window: WebviewWindow,
    enabled: bool,
) -> Result<Snapshot, &'static str> {
    #[cfg(windows)]
    if window.label() == crate::island::WINDOW_LABEL {
        use tauri::Manager;
        let app = window.app_handle().clone();
        return tauri::async_runtime::spawn_blocking(move || service::set_enabled(&app, enabled))
            .await
            .map_err(|_| "gameModeUnavailable")?;
    }
    let _ = (window, enabled);
    Err("gameModeUnavailable")
}

pub fn shutdown(app: &tauri::AppHandle) {
    #[cfg(windows)]
    let _ = service::set_enabled(app, false);
    #[cfg(not(windows))]
    let _ = app;
}
