// Memory → Copies: the texts you copy, to keep the ones worth keeping. Port of ClipKeeper.swift.
//
// The last copies stay in memory only (never on disk) and go when Coucou quits; Keep saves one in
// Coucou's folder (clips/kept.json). What password managers mark as not to be watched and Coucou's
// own pastes (Flow) are left out. A kept text can be summed up or corrected by Claude, the way
// Flow cleans up a dictation (your key, or your own Claude Code).
//
// On Windows the system signals clipboard changes. On Linux, check once a second while enabled.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::platform::config_dir;

pub const RECENT_LIMIT: usize = 30;
/// Longer than this, it's a file or a log, not something to keep here.
pub const MAX_LENGTH: usize = 50_000;
const REWORK_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub text: String,
    /// Milliseconds since 1970.
    pub date: u64,
    /// The app in front when it was copied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// Claude's corrected version, waiting to replace the text or be copied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corrected: Option<String>,
}

#[derive(Default)]
struct Keeper {
    recent: Vec<Clip>,
    kept: Vec<Clip>,
    working: HashSet<String>,
    failed: HashSet<String>,
    loaded: bool,
}

/// What the Copies page shows.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub watching: bool,
    pub recent: Vec<Clip>,
    pub kept: Vec<Clip>,
    pub working: Vec<String>,
    pub failed: Vec<String>,
    /// Claude can sum up and correct (a key, or Claude Code).
    pub ai: bool,
}

static KEEPER: Mutex<Option<Keeper>> = Mutex::new(None);
static WATCHER: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();
static WATCH: OnceLock<Mutex<Watch>> = OnceLock::new();
#[cfg(not(windows))]
static WATCH_CHANGED: std::sync::Condvar = std::sync::Condvar::new();

#[derive(Clone, Copy)]
struct Watch {
    on: bool,
    generation: u64,
}

fn watch() -> &'static Mutex<Watch> {
    WATCH.get_or_init(|| Mutex::new(Watch { on: !watch_file().exists(), generation: 0 }))
}

fn with<T>(f: impl FnOnce(&mut Keeper) -> T) -> T {
    let mut slot = KEEPER.lock().unwrap();
    let keeper = slot.get_or_insert_with(Keeper::default);
    if !keeper.loaded {
        keeper.kept = load_kept();
        keeper.loaded = true;
    }
    f(keeper)
}

fn dir() -> PathBuf {
    config_dir().join("clips")
}

fn kept_file() -> PathBuf {
    dir().join("kept.json")
}

fn watch_file() -> PathBuf {
    dir().join("watch-off")
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_id() -> String {
    static N: Mutex<u64> = Mutex::new(0);
    let mut n = N.lock().unwrap();
    *n += 1;
    format!("{:x}-{:x}", now_ms(), *n)
}

fn load_kept() -> Vec<Clip> {
    std::fs::read(kept_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_kept(kept: &[Clip]) {
    let _ = std::fs::create_dir_all(dir());
    if let Ok(data) = serde_json::to_vec_pretty(kept) {
        let tmp = kept_file().with_extension("json.tmp");
        if std::fs::write(&tmp, data).is_ok() {
            let _ = std::fs::rename(&tmp, kept_file());
        }
    }
}

pub fn view() -> View {
    let ai = crate::flow::cleanup::has_key();
    let watch = watch().lock().unwrap();
    with(|k| View {
        watching: watch.on,
        recent: k.recent.clone(),
        kept: k.kept.clone(),
        working: k.working.iter().cloned().collect(),
        failed: k.failed.iter().cloned().collect(),
        ai,
    })
}

fn changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("clips-changed", ());
    }
}

/// A copy worth listing: trimmed, not empty, not a whole file.
pub fn usable(raw: &str) -> Option<String> {
    let text = raw.trim();
    (!text.is_empty() && text.chars().count() <= MAX_LENGTH).then(|| text.to_string())
}

/// Newest first, no twice the same text, at most RECENT_LIMIT.
pub fn push_recent(recent: &mut Vec<Clip>, clip: Clip) {
    recent.retain(|c| c.text != clip.text);
    recent.insert(0, clip);
    recent.truncate(RECENT_LIMIT);
}

fn add(text: String, generation: u64) {
    let app = crate::flow::os::foreground_app().map(|(_, name)| name);
    let clip = Clip { id: new_id(), text, date: now_ms(), app, summary: None, corrected: None };
    let watch = watch().lock().unwrap();
    if !watch.on || watch.generation != generation {
        return;
    }
    with(|k| push_recent(&mut k.recent, clip));
    drop(watch);
    changed();
}

// ── Watching ────────────────────────────────────────────────────────────────

/// Starts the platform clipboard watcher once.
pub fn start(app: AppHandle) {
    let _ = APP.set(app);
    if WATCHER.swap(true, Ordering::SeqCst) {
        return;
    }
    #[cfg(windows)]
    std::thread::spawn(|| {
        if let Err(err) = windows_watch::run() {
            crate::log::line(format!("clipboard watcher: {err}"));
        }
    });
    #[cfg(not(windows))]
    std::thread::spawn(watch_linux);
}

#[cfg(windows)]
mod windows_watch {
    use super::{secret_on_clipboard, watch};
    use std::sync::Mutex;

    use windows::core::{w, Error, PCWSTR, Result};
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::System::DataExchange::{AddClipboardFormatListener, RemoveClipboardFormatListener};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, GetMessageW, PostMessageW, HWND_MESSAGE, MSG,
        WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CLIPBOARDUPDATE,
    };

    // The watcher owns this message-only window. Other threads can post a preference change.
    static WINDOW: Mutex<Option<isize>> = Mutex::new(None);

    pub fn preference_changed() {
        if let Some(hwnd) = *WINDOW.lock().unwrap() {
            let _ = unsafe { PostMessageW(Some(HWND(hwnd as _)), WM_APP, WPARAM(0), LPARAM(0)) };
        }
    }

    pub fn run() -> Result<()> {
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0), w!("STATIC"), PCWSTR::null(), WINDOW_STYLE(0),
                0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None,
            )?
        };
        *WINDOW.lock().unwrap() = Some(hwnd.0 as isize);
        let result = listen(hwnd);
        *WINDOW.lock().unwrap() = None;
        let _ = unsafe { DestroyWindow(hwnd) };
        result
    }

    fn listen(hwnd: HWND) -> Result<()> {
        let mut generation = None;
        let mut last_seq = None;
        let mut msg = MSG::default();
        loop {
            let pref = *watch().lock().unwrap();
            let next = pref.on.then_some(pref.generation);
            if generation != next {
                if generation.is_none() {
                    unsafe { AddClipboardFormatListener(hwnd)?; }
                } else if next.is_none() {
                    unsafe { RemoveClipboardFormatListener(hwnd)?; }
                }
                generation = next;
                // Ignore what was already on the clipboard when watching started.
                last_seq = next.and_then(|_| clipboard_win::seq_num());
            }

            match unsafe { GetMessageW(&mut msg, Some(hwnd), 0, 0) }.0 {
                -1 => return Err(Error::from_win32()),
                0 => return Ok(()),
                _ => {}
            }
            let Some(active) = generation else { continue };
            if msg.message != WM_CLIPBOARDUPDATE || watch().lock().unwrap().generation != active {
                continue;
            }
            let seq = clipboard_win::seq_num();
            if seq.is_none() || last_seq == seq {
                continue;
            }
            last_seq = seq;
            if secret_on_clipboard() {
                continue;
            }
            // The sequence also guards against replacing a reviewed copy with a private one.
            if let Some(text) = crate::flow::paste::read_text() {
                if clipboard_win::seq_num() == seq {
                    super::record(text, active);
                }
            }
        }
    }
}

#[cfg(not(windows))]
fn watch_linux() {
    loop {
        let state = WATCH_CHANGED.wait_while(watch().lock().unwrap(), |state| !state.on).unwrap();
        let generation = state.generation;
        drop(state);
        let mut last = crate::flow::paste::read_text();
        loop {
            let (state, _) = WATCH_CHANGED.wait_timeout_while(
                watch().lock().unwrap(), Duration::from_secs(1),
                |state| state.generation == generation,
            ).unwrap();
            if state.generation != generation {
                break;
            }
            drop(state);
            let text = crate::flow::paste::read_text();
            if text != last {
                last = text;
                if let Some(text) = &last {
                    record(text.clone(), generation);
                }
            }
        }
    }
}

fn record(text: String, generation: u64) {
    if !crate::flow::paste::is_own(&text) {
        if let Some(text) = usable(&text) {
            add(text, generation);
        }
    }
}

/// Password managers (and Coucou's own pastes) mark what no clipboard watcher should see.
#[cfg(windows)]
fn secret_on_clipboard() -> bool {
    ["ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore", "CanIncludeInClipboardHistory"]
        .iter()
        .any(|name| clipboard_win::register_format(name).is_some_and(|f| clipboard_win::is_format_avail(f.get())))
}

// ── Keeping ─────────────────────────────────────────────────────────────────

pub fn set_watching(on: bool) -> Result<(), String> {
    let mut watch = watch().lock().unwrap();
    let _ = std::fs::create_dir_all(dir());
    if on {
        match std::fs::remove_file(watch_file()) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    } else {
        std::fs::write(watch_file(), b"").map_err(|e| e.to_string())?;
        with(|k| k.recent.clear());
    }
    if watch.on != on {
        watch.on = on;
        watch.generation = watch.generation.wrapping_add(1);
        #[cfg(windows)]
        windows_watch::preference_changed();
        #[cfg(not(windows))]
        WATCH_CHANGED.notify_all();
    }
    drop(watch);
    changed();
    Ok(())
}

pub fn keep(id: &str) {
    with(|k| {
        let Some(i) = k.recent.iter().position(|c| c.id == id) else { return };
        let clip = k.recent.remove(i);
        if !k.kept.iter().any(|c| c.text == clip.text) {
            k.kept.insert(0, clip);
            save_kept(&k.kept);
        }
    });
    changed();
}

/// What's on the clipboard now, kept even when the clipboard isn't watched. False when it holds no text.
pub fn keep_clipboard() -> bool {
    let Some(text) = crate::flow::paste::read_text().as_deref().and_then(usable) else { return false };
    let app = crate::flow::os::foreground_app().map(|(_, name)| name);
    with(|k| {
        k.recent.retain(|c| c.text != text);
        if !k.kept.iter().any(|c| c.text == text) {
            k.kept.insert(0, Clip { id: new_id(), text, date: now_ms(), app, summary: None, corrected: None });
            save_kept(&k.kept);
        }
    });
    changed();
    true
}

pub fn remove(id: &str) {
    with(|k| {
        k.recent.retain(|c| c.id != id);
        let before = k.kept.len();
        k.kept.retain(|c| c.id != id);
        if k.kept.len() != before {
            save_kept(&k.kept);
        }
    });
    changed();
}

/// Back on the clipboard; not counted as a new copy (Coucou's own text is left out).
pub fn copy(text: &str) -> bool {
    crate::flow::paste::copy(text)
}

fn update(id: &str, change: impl FnOnce(&mut Clip)) {
    with(|k| {
        if let Some(c) = k.kept.iter_mut().find(|c| c.id == id) {
            change(c);
            save_kept(&k.kept);
        }
    });
    changed();
}

pub fn apply_correction(id: &str) {
    update(id, |c| {
        if let Some(fixed) = c.corrected.take() {
            c.text = fixed;
        }
    });
}

pub fn drop_correction(id: &str) {
    update(id, |c| c.corrected = None);
}

const SUMMARY: &str = "The text to work on is between <dictation> tags: something the user copied and kept. \
Sum it up in one to three short sentences, in the text's own language. Keep names, numbers and dates exactly. \
Answer with the summary only, no introduction, no tags.";

const CORRECTION: &str = "The text to work on is between <dictation> tags: something the user copied and kept. \
Correct its spelling, grammar and punctuation, in its own language. Keep its meaning, its tone, its line breaks, \
its Markdown, its code and its links exactly. Answer with the corrected text only, no introduction, no tags. \
If nothing needs correcting, answer with the text as it is.";

/// Claude sums the kept text up ("summary") or corrects it ("correction"); the page hears
/// `clips-changed` when it's done.
pub async fn rework(id: String, kind: String) -> Result<(), String> {
    let system = match kind.as_str() {
        "summary" => SUMMARY,
        "correction" => CORRECTION,
        _ => return Err("unknown".into()),
    };
    let text = with(|k| {
        let text = k.kept.iter().find(|c| c.id == id).map(|c| c.text.clone())?;
        if !k.working.insert(id.clone()) {
            return None;
        }
        k.failed.remove(&id);
        Some(text)
    });
    let Some(text) = text else { return Ok(()) };
    changed();
    let user = format!("<dictation>\n{text}\n</dictation>");
    let reply = crate::claude::complete(crate::flow::cleanup::MODEL, system, &user, 4096, REWORK_TIMEOUT).await;
    with(|k| {
        k.working.remove(&id);
    });
    match reply {
        Ok(out) => {
            let out = out.replace("<dictation>", "").replace("</dictation>", "").trim().to_string();
            if out.is_empty() {
                with(|k| k.failed.insert(id.clone()));
                changed();
                return Ok(());
            }
            update(&id, |c| {
                if kind == "summary" {
                    c.summary = Some(out);
                } else {
                    c.corrected = Some(out);
                }
            });
            Ok(())
        }
        Err(err) => {
            crate::log::line(format!("clips: {kind} failed: {err}"));
            with(|k| k.failed.insert(id.clone()));
            changed();
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(text: &str) -> Clip {
        Clip { id: text.into(), text: text.into(), date: 0, app: None, summary: None, corrected: None }
    }

    #[test]
    fn the_newest_copy_comes_first_once_and_the_list_stays_short() {
        let mut recent = Vec::new();
        for i in 0..40 {
            push_recent(&mut recent, clip(&format!("copy {i}")));
        }
        assert_eq!(recent.len(), RECENT_LIMIT);
        assert_eq!(recent[0].text, "copy 39");
        push_recent(&mut recent, clip("copy 30"));
        assert_eq!(recent[0].text, "copy 30");
        assert_eq!(recent.iter().filter(|c| c.text == "copy 30").count(), 1);
    }

    #[test]
    fn blank_and_huge_copies_are_left_out() {
        assert_eq!(usable("  \n\t "), None);
        assert_eq!(usable("  hello \n"), Some("hello".into()));
        assert_eq!(usable(&"x".repeat(MAX_LENGTH + 1)), None);
    }

    #[test]
    fn a_kept_file_from_an_older_build_still_reads() {
        let kept: Vec<Clip> = serde_json::from_str(r#"[{"id":"a","text":"hi","date":1}]"#).unwrap();
        assert_eq!(kept[0].summary, None);
        let back = serde_json::to_string(&kept).unwrap();
        assert!(!back.contains("summary"), "{back}");
    }
}
