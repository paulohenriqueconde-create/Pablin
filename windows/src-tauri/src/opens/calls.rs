//! One in-memory call and one connection per enabled Opens integration.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::AbortHandle;

#[cfg(windows)]
#[path = "automation.rs"]
mod automation;
#[cfg(windows)]
#[path = "events.rs"]
mod events;
#[cfg(windows)]
#[path = "toasts.rs"]
mod toasts;

use super::{Error, PhoneMode};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Answer,
    Decline,
    Hangup,
    Survey,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Ringing,
    Dialing,
    Active,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    id: String,
    phase: Phase,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    callback_extension: Option<String>,
    answer_requested: bool,
    auto_answer_failed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_answer_error: Option<&'static str>,
    #[serde(skip)]
    key: Option<String>,
    #[serde(skip)]
    channel: Option<String>,
    #[serde(skip)]
    toast: Option<u32>,
    #[serde(skip)]
    socket_ringing: bool,
    #[serde(skip)]
    retry_on_toast: bool,
}

#[derive(Default)]
struct Tracker {
    paused: bool,
    enabled: bool,
    webphone: bool,
    sip_device: Option<String>,
    generation: u64,
    next: u64,
    call: Option<Call>,
    workers: Vec<AbortHandle>,
    expiry: Option<AbortHandle>,
    callback: Option<AbortHandle>,
}

static TRACKER: Mutex<Tracker> = Mutex::new(Tracker {
    paused: false,
    enabled: false,
    webphone: false,
    sip_device: None,
    generation: 0,
    next: 0,
    call: None,
    workers: Vec::new(),
    expiry: None,
    callback: None,
});

static ACTION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn snapshot() -> Option<Call> {
    TRACKER.lock().ok()?.call.clone()
}

fn emit(app: &AppHandle, call: Option<&Call>) {
    let _ = app.emit_to(crate::island::WINDOW_LABEL, "opens-call-state", call);
}

#[cfg(windows)]
fn current_sip_worker(generation: u64) -> bool {
    TRACKER.lock().is_ok_and(|tracker| {
        tracker.enabled && !tracker.webphone && tracker.generation == generation
    })
}

#[cfg(windows)]
fn peer_status(app: &AppHandle, generation: u64, extension: &str, online: bool) {
    if current_sip_worker(generation) {
        let _ = app.emit_to(
            crate::island::WINDOW_LABEL,
            "opens-sip-peer-status",
            serde_json::json!({ "extension": extension, "online": online }),
        );
    }
}

#[cfg(windows)]
fn dial_failed(app: &AppHandle, generation: u64, extension: &str, message: Option<&str>) {
    if current_sip_worker(generation) {
        let _ = app.emit_to(
            crate::island::WINDOW_LABEL,
            "opens-dial-failed",
            serde_json::json!({ "extension": extension, "message": message }),
        );
    }
}

impl Tracker {
    fn clear(&mut self, app: &AppHandle) {
        if let Some(task) = self.callback.take() {
            task.abort();
        }
        if let Some(timer) = self.expiry.take() {
            timer.abort();
        }
        if self.call.take().is_some() {
            emit(app, None);
        }
    }

    fn publish(&mut self, app: &AppHandle, call: Call) {
        if self.call.as_ref() == Some(&call) {
            return;
        }
        if let Some(timer) = self.expiry.take() {
            timer.abort();
        }
        let delay = match call.phase {
            Phase::Ringing | Phase::Dialing => Duration::from_secs(50),
            Phase::Active => Duration::from_secs(2 * 60 * 60),
        };
        let id = call.id.clone();
        let task_app = app.clone();
        self.expiry = Some(
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Ok(mut state) = TRACKER.lock() {
                    if state.call.as_ref().is_some_and(|c| c.id == id)
                        && state
                            .expiry
                            .as_ref()
                            .is_some_and(|task| task.id() == tokio::task::id())
                    {
                        state.expiry.take();
                        state.clear(&task_app);
                    }
                }
            })
            .inner()
            .abort_handle(),
        );
        self.call = Some(call);
        if let Some(state) = self.call.as_ref() {
            emit(app, Some(state));
        }
    }

    fn new_call(&mut self, phase: Phase, label: String) -> Call {
        self.next = self.next.wrapping_add(1);
        Call {
            id: self.next.to_string(),
            phase,
            label,
            callback_extension: None,
            answer_requested: false,
            auto_answer_failed: false,
            auto_answer_error: None,
            key: None,
            channel: None,
            toast: None,
            socket_ringing: false,
            retry_on_toast: false,
        }
    }

    #[cfg(windows)]
    fn start_callback_probe(
        &mut self,
        app: &AppHandle,
        id: String,
        destination: String,
        extension: String,
    ) {
        let app = app.clone();
        self.callback = Some(
            tauri::async_runtime::spawn(async move {
                auto_answer(app, id, destination, extension).await;
            })
            .inner()
            .abort_handle(),
        );
    }

    #[cfg(windows)]
    fn retry_after_toast(&mut self, app: &AppHandle, call: &mut Call) {
        if !call.retry_on_toast
            || self.callback.is_some()
            || call.toast.is_none()
            || !matches!(
                call.auto_answer_error,
                Some("openPhone" | "callControl" | "callInputBlocked")
            )
        {
            return;
        }
        if let Some(extension) = call.callback_extension.clone() {
            call.retry_on_toast = false;
            call.auto_answer_failed = false;
            call.auto_answer_error = None;
            self.start_callback_probe(app, call.id.clone(), call.label.clone(), extension);
        }
    }
}

pub fn sync(app: &AppHandle, force: bool) {
    let (enabled, webphone, sip_device) = app.try_state::<crate::Shared>()
        .and_then(|shared| shared.settings.lock().ok().map(|s| {
            let webphone = s.opens_phone_mode == PhoneMode::Webphone;
            let device = if webphone { None } else { super::extension(&s.opens_extension).map(str::to_owned) };
            (cfg!(windows) && s.opens_enabled, webphone, device)
        }))
        .unwrap_or_default();
    let Ok(mut tracker) = TRACKER.lock() else {
        return;
    };
    let enabled = enabled && !tracker.paused;
    if tracker.enabled == enabled && tracker.webphone == webphone && tracker.sip_device == sip_device && !force {
        return;
    }
    tracker.enabled = enabled;
    tracker.webphone = webphone;
    tracker.sip_device = sip_device.clone();
    tracker.generation = tracker.generation.wrapping_add(1);
    for worker in tracker.workers.drain(..) {
        worker.abort();
    }
    if let Some(callback) = tracker.callback.take() {
        callback.abort();
    }
    tracker.clear(app);
    #[cfg(windows)]
    if enabled {
        let generation = tracker.generation;
        let events_app = app.clone();
        tracker.workers.push(
            tauri::async_runtime::spawn(events::run(events_app, generation, sip_device))
                .inner()
                .abort_handle(),
        );
        if webphone {
            let toasts_app = app.clone();
            tracker.workers.push(
                tauri::async_runtime::spawn(toasts::run(toasts_app, generation))
                    .inner()
                    .abort_handle(),
            );
        }
    }
}

pub fn set_paused(app: &AppHandle, paused: bool) {
    if let Ok(mut tracker) = TRACKER.lock() {
        tracker.paused = paused;
    }
    sync(app, false);
}

pub fn shutdown(app: &AppHandle) {
    set_paused(app, true);
}

#[cfg(windows)]
pub(super) fn same_number(a: &str, b: &str) -> bool {
    let digits = |s: &str| s.chars().filter(char::is_ascii_digit).collect::<String>();
    let a = digits(a);
    let b = digits(b);
    a.len() >= 3 && a == b
        || (a.len().min(b.len()) >= 8
            && (a.strip_prefix("55") == Some(b.as_str())
                || b.strip_prefix("55") == Some(a.as_str())))
}

#[cfg(windows)]
fn same_extension(label: &str, extension: &str) -> bool {
    let label = label.trim();
    if label.eq_ignore_ascii_case(extension) {
        return true;
    }
    let Some((prefix, value)) = label.split_once([':', ' ']) else {
        return false;
    };
    (prefix.eq_ignore_ascii_case("ramal") || prefix.eq_ignore_ascii_case("extension"))
        && value
            .trim_start_matches([':', ' '])
            .trim()
            .eq_ignore_ascii_case(extension)
}

#[cfg(windows)]
fn same_call(call: &Call, key: Option<&str>, channel: Option<&str>, label: &str) -> bool {
    match (call.key.as_deref(), key) {
        (Some(a), Some(b)) => a == b,
        _ => {
            call.channel
                .as_deref()
                .zip(channel)
                .is_some_and(|(a, b)| a == b)
                || same_number(&call.label, label)
                || (!label.is_empty() && call.label == label)
        }
    }
}

#[cfg(windows)]
pub(super) fn report(
    app: &AppHandle,
    generation: u64,
    phase: Phase,
    label: String,
    key: Option<String>,
    channel: Option<String>,
    toast: Option<u32>,
) {
    let Ok(mut tracker) = TRACKER.lock() else {
        return;
    };
    if !tracker.enabled || tracker.generation != generation {
        return;
    }

    let mut call = if let Some(active) = tracker.call.as_ref().filter(|call| {
        same_call(call, key.as_deref(), channel.as_deref(), &label)
            || toast.is_some_and(|id| call.toast == Some(id))
            // An anonymous toast can corroborate timing, but never identifies the caller.
            || (phase == Phase::Ringing
                && toast.is_some()
                && label.is_empty()
                && call.callback_extension.is_some())
            || (call.phase == Phase::Dialing
                && phase == Phase::Ringing
                && call.callback_extension.as_deref().is_some_and(|extension| {
                    same_extension(&label, extension)
                        || call
                            .channel
                            .as_ref()
                            .zip(channel.as_ref())
                            .is_some_and(|(dial, ring)| dial == ring)
                }))
    }) {
        if (active.phase == Phase::Active && phase != Phase::Active)
            || (active.phase == Phase::Ringing && phase == Phase::Dialing)
        {
            return;
        }
        let mut call = active.clone();
        call.phase = phase;
        if phase == Phase::Active {
            call.answer_requested = false;
            call.auto_answer_failed = false;
            call.auto_answer_error = None;
        }
        if call.label.is_empty()
            || (active.phase == Phase::Dialing && phase == Phase::Ringing && !label.is_empty())
        {
            call.label = label;
        }
        call
    } else {
        if tracker.call.as_ref().is_some_and(|call| {
            call.phase == Phase::Active || (call.phase == Phase::Ringing && phase == Phase::Dialing)
        }) {
            return;
        }
        tracker.new_call(phase, label)
    };
    if phase == Phase::Ringing && toast.is_none() && key.is_some() {
        call.socket_ringing = true;
    }
    if key.is_some() {
        call.key = key;
    }
    if phase == Phase::Active {
        if let Some(callback) = tracker.callback.take() {
            callback.abort();
        }
    }
    // Keep the channel confirmed by the originate request until its callback rings.
    if channel.is_some() && (phase != Phase::Dialing || call.callback_extension.is_none()) {
        call.channel = channel;
    }
    if toast.is_some() {
        call.toast = toast;
        tracker.retry_after_toast(app, &mut call);
    }
    tracker.publish(app, call);
}

#[cfg(windows)]
pub(super) fn ended(app: &AppHandle, generation: u64, key: Option<&str>, toast: Option<u32>) {
    let Ok(mut tracker) = TRACKER.lock() else {
        return;
    };
    if tracker.generation == generation
        && tracker.call.as_ref().is_some_and(|call| {
            key.is_some_and(|id| call.key.as_deref() == Some(id))
                || toast.is_some_and(|id| {
                    call.toast == Some(id)
                        && call.key.is_none()
                        && call.callback_extension.is_none()
                        && call.phase == Phase::Ringing
                })
        })
    {
        tracker.clear(app);
    }
}

pub(super) fn originated(
    app: &AppHandle,
    destination: String,
    from: String,
    channel: String,
    auto: bool,
) -> Option<String> {
    #[cfg(not(windows))]
    {
        let _ = (app, destination, from, channel, auto);
        None
    }
    #[cfg(windows)]
    {
        let mut tracker = TRACKER.lock().ok()?;
        if !tracker.enabled || !tracker.webphone {
            return None;
        }
        let mut call = match tracker.call.as_ref() {
            Some(current) if current.phase == Phase::Ringing || current.phase == Phase::Dialing => {
                if !same_call(current, None, Some(&channel), &destination)
                    && !same_extension(&current.label, &from)
                    && !(current.phase == Phase::Ringing
                        && current.label.is_empty()
                        && current.toast.is_some()
                        && current.key.is_none()
                        && current.channel.is_none())
                {
                    return None;
                }
                current.clone()
            }
            Some(_) => return None,
            None => tracker.new_call(Phase::Dialing, destination.clone()),
        };
        if let Some(task) = tracker.callback.take() {
            task.abort();
        }
        call.channel = Some(channel);
        call.callback_extension = Some(from.clone());
        call.retry_on_toast = auto && call.toast.is_none();
        let id = call.id.clone();
        tracker.publish(app, call);
        if auto {
            tracker.start_callback_probe(app, id.clone(), destination, from);
        }
        Some(id)
    }
}

#[cfg(windows)]
fn callback_current(id: &str) -> bool {
    TRACKER.lock().is_ok_and(|tracker| {
        tracker.callback.is_some()
            && tracker.call.as_ref().is_some_and(|call| {
                call.id == id && call.phase != Phase::Active && !call.answer_requested
            })
    })
}

#[cfg(windows)]
async fn auto_answer(app: AppHandle, id: String, destination: String, from: String) {
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    let mut select_tab = true;
    let mut failure = "callControl";
    while std::time::Instant::now() < deadline {
        if !callback_current(&id) {
            return;
        }
        let Ok(_guard) = ACTION.try_lock() else {
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        };
        let Some(call) = snapshot().filter(|c| c.id == id && c.phase != Phase::Active) else {
            return;
        };
        // Only answer a callback that matches this dial, either by the call's
        // channel or by the number actually displayed beside the green button.
        let expected = if call.phase == Phase::Ringing
            && !call.label.is_empty()
            && !same_extension(&call.label, &from)
        {
            call.label
        } else {
            destination.clone()
        };
        let call_id = id.clone();
        let confirmed_callback = call.phase == Phase::Ringing
            && call.callback_extension.is_some()
            && call.socket_ringing;
        let extension = from.clone();
        let allow_tab_switch = std::mem::take(&mut select_tab);
        let probe = tauri::async_runtime::spawn_blocking(move || {
            automation::invoke(
                Action::Answer,
                automation::CallIdentity {
                    number: Some(&expected),
                    callback_extension: Some(&extension),
                    confirmed_callback,
                },
                allow_tab_switch,
                deadline,
                || callback_current(&call_id),
            )
        });
        let matched = tokio::time::timeout_at(deadline.into(), probe)
            .await
            .ok()
            .and_then(Result::ok);
        match matched {
            Some(Ok(())) | Some(Err(Error::CallInputUnconfirmed)) => {
                answer_requested(&app, &id);
                return;
            }
            Some(Err(Error::CallChanged)) if !callback_current(&id) => return,
            Some(Err(Error::OpenPhone)) => failure = "openPhone",
            Some(Err(Error::CallInputBlocked)) => failure = "callInputBlocked",
            None => {
                failure = "callInputUnconfirmed";
                break;
            }
            _ => failure = "callControl",
        }
        drop(_guard);
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    if let Ok(mut tracker) = TRACKER.lock() {
        if let Some(mut call) = tracker
            .call
            .clone()
            .filter(|call| call.id == id && call.phase != Phase::Active)
        {
            if tracker.callback.take().is_some() {
                call.auto_answer_failed = true;
                call.auto_answer_error = Some(failure);
                tracker.retry_after_toast(&app, &mut call);
                tracker.publish(&app, call);
            }
        }
    }
}

#[cfg(windows)]
fn answer_requested(app: &AppHandle, id: &str) {
    let Ok(mut tracker) = TRACKER.lock() else {
        return;
    };
    let Some(mut call) = tracker
        .call
        .clone()
        .filter(|call| call.id == id && call.phase != Phase::Active)
    else {
        return;
    };
    call.phase = Phase::Ringing;
    call.answer_requested = true;
    call.auto_answer_failed = false;
    call.auto_answer_error = None;
    tracker.publish(app, call);

    // UI Automation acknowledges the click, while Opens confirms the WebRTC session.
    let app = app.clone();
    let id = id.to_owned();
    tracker.callback = Some(
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            if let Ok(mut tracker) = TRACKER.lock() {
                if let Some(mut call) = tracker
                    .call
                    .clone()
                    .filter(|call| call.id == id && call.answer_requested)
                {
                    tracker.callback.take();
                    call.answer_requested = false;
                    call.auto_answer_failed = true;
                    call.auto_answer_error = Some("callInputUnconfirmed");
                    tracker.publish(&app, call);
                }
            }
        })
        .inner()
        .abort_handle(),
    );
}

#[cfg(windows)]
fn applied(app: &AppHandle, action: Action, id: Option<&str>) {
    let Ok(mut tracker) = TRACKER.lock() else {
        return;
    };
    if matches!(action, Action::Decline | Action::Hangup)
        && tracker
            .call
            .as_ref()
            .is_some_and(|call| Some(call.id.as_str()) == id)
    {
        tracker.clear(app);
    }
}

pub(super) async fn act(app: AppHandle, action: Action, id: Option<String>) -> Result<(), Error> {
    #[cfg(not(windows))]
    {
        let _ = (app, action, id);
        Err(Error::Unavailable)
    }
    #[cfg(windows)]
    {
        let matches = move |call: Option<&Call>, id: Option<&str>| match action {
            Action::Answer => call.is_some_and(|c| {
                Some(c.id.as_str()) == id
                    && !c.answer_requested
                    && (c.phase == Phase::Ringing
                        || (c.phase == Phase::Dialing && c.callback_extension.is_some()))
            }),
            Action::Decline => {
                call.is_some_and(|c| Some(c.id.as_str()) == id && c.phase == Phase::Ringing)
            }
            Action::Hangup => {
                call.map(|c| c.id.as_str()) == id
                    && !call.is_some_and(|c| {
                        c.phase == Phase::Ringing && c.callback_extension.is_none()
                    })
            }
            Action::Survey => {
                call.map(|c| c.id.as_str()) == id && call.is_none_or(|c| c.phase == Phase::Active)
            }
        };
        // A manual action on this call wins over a callback probe that has not clicked yet.
        if let Ok(mut tracker) = TRACKER.lock() {
            if matches(tracker.call.as_ref(), id.as_deref()) && id.is_some() {
                tracker.callback.take();
                if let Some(call) = tracker.call.as_mut() {
                    call.retry_on_toast = false;
                }
            }
        }
        let _guard = tokio::time::timeout(Duration::from_secs(2), ACTION.lock())
            .await
            .map_err(|_| Error::CallControl)?;
        let call = snapshot();
        if !matches(call.as_ref(), id.as_deref()) {
            return Err(Error::CallChanged);
        }
        let number = call
            .as_ref()
            .filter(|call| {
                !call
                    .callback_extension
                    .as_deref()
                    .is_some_and(|extension| same_extension(&call.label, extension))
            })
            .map(|c| c.label.clone())
            .filter(|l| {
                l.chars()
                    .all(|ch| ch.is_ascii_digit() || ch.is_whitespace() || "+()-.".contains(ch))
                    && l.bytes().filter(u8::is_ascii_digit).take(3).count() == 3
            });
        let expected = id.clone();
        let callback_extension = call.and_then(|call| {
            (call.phase != Phase::Active)
                .then_some(call.callback_extension)
                .flatten()
        });
        tauri::async_runtime::spawn_blocking(move || {
            automation::invoke(
                action,
                automation::CallIdentity {
                    number: number.as_deref(),
                    callback_extension: callback_extension.as_deref(),
                    confirmed_callback: false,
                },
                true,
                std::time::Instant::now() + Duration::from_secs(4),
                || {
                    TRACKER.lock().is_ok_and(|state| {
                        state.enabled && state.webphone && matches(state.call.as_ref(), expected.as_deref())
                    })
                },
            )
        })
        .await
        .map_err(|_| Error::CallControl)??;
        if let (Action::Answer, Some(id)) = (action, id.as_deref()) {
            answer_requested(&app, id);
        } else {
            applied(&app, action, id.as_deref());
        }
        Ok(())
    }
}
