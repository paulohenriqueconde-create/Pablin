use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::Notify;

const EVENT: &str = "agenda-changed";
const MAX_JS_DATE: i64 = 8_640_000_000_000_000;
const LOCK_ERROR: &str = "Não foi possível acessar a agenda.";
const READ_ERROR: &str = "Não foi possível ler os lembretes da agenda.";
const WRITE_ERROR: &str = "Não foi possível salvar os lembretes da agenda.";
const MISSING_ITEM: &str = "O lembrete não foi encontrado.";
const INVALID_DATE: &str = "Escolha uma data e hora válidas.";

static SCHEDULE_CHANGED: Notify = Notify::const_new();

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    id: String,
    title: String,
    due_at: i64,
    #[serde(default)]
    note: String,
    completed_at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    id: Option<String>,
    title: String,
    due_at: i64,
    #[serde(default)]
    note: String,
}

pub struct AgendaState {
    path: PathBuf,
    access: Mutex<()>,
}

impl Default for AgendaState {
    fn default() -> Self {
        Self::new(
            crate::settings::config_dir()
                .join("agenda")
                .join("reminders.json"),
        )
    }
}

impl AgendaState {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            access: Mutex::new(()),
        }
    }

    fn list(&self) -> Result<Vec<Item>, String> {
        let _guard = self.access.lock().map_err(|_| LOCK_ERROR)?;
        self.read_items()
    }

    fn read_items(&self) -> Result<Vec<Item>, String> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                crate::log::line(format!("agenda: read failed ({error})"));
                return Err(READ_ERROR.into());
            }
        };
        let mut items: Vec<Item> = serde_json::from_slice(&bytes).map_err(|error| {
            crate::log::line(format!("agenda: invalid JSON ({error})"));
            READ_ERROR
        })?;
        sort_items(&mut items);
        Ok(items)
    }

    fn update(
        &self,
        change: impl FnOnce(&mut Vec<Item>) -> Result<(), String>,
    ) -> Result<Vec<Item>, String> {
        let _guard = self.access.lock().map_err(|_| LOCK_ERROR)?;
        let mut items = self.read_items()?;
        change(&mut items)?;
        sort_items(&mut items);
        write_items(&self.path, &items).map_err(|error| {
            crate::log::line(format!("agenda: write failed ({error})"));
            WRITE_ERROR
        })?;
        Ok(items)
    }

    fn save(&self, input: Input) -> Result<Vec<Item>, String> {
        let title = input.title.trim().to_owned();
        if title.is_empty() {
            return Err("Informe um título para o lembrete.".into());
        }
        let due_at = valid_date(input.due_at)?;
        let note = input.note.trim().to_owned();
        self.update(move |items| {
            if let Some(id) = input.id {
                let item = find_item(items, &id)?;
                item.title = title;
                item.note = note;
                item.due_at = due_at;
            } else {
                items.push(Item {
                    id: new_id()?,
                    title,
                    due_at,
                    note,
                    completed_at: None,
                });
            }
            Ok(())
        })
    }

    fn complete(&self, id: &str, now: i64) -> Result<Vec<Item>, String> {
        self.update(|items| {
            find_item(items, id)?.completed_at.get_or_insert(now);
            Ok(())
        })
    }

    fn snooze(&self, id: &str, minutes: u32, now: i64) -> Result<Vec<Item>, String> {
        if minutes == 0 {
            return Err("Escolha por quantos minutos adiar o lembrete.".into());
        }
        self.update(|items| {
            let item = find_item(items, id)?;
            if item.completed_at.is_some() {
                return Err("Este lembrete já foi concluído.".into());
            }
            let new_due = item
                .due_at
                .max(now)
                .saturating_add(i64::from(minutes) * 60_000);
            item.due_at = valid_date(new_due)?;
            Ok(())
        })
    }

    fn delete(&self, id: &str) -> Result<Vec<Item>, String> {
        self.update(|items| {
            let index = items
                .iter()
                .position(|item| item.id == id)
                .ok_or(MISSING_ITEM)?;
            items.remove(index);
            Ok(())
        })
    }
}

fn sort_items(items: &mut [Item]) {
    items.sort_by(|a, b| a.due_at.cmp(&b.due_at).then_with(|| a.id.cmp(&b.id)));
}

fn find_item<'a>(items: &'a mut [Item], id: &str) -> Result<&'a mut Item, String> {
    items
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or_else(|| MISSING_ITEM.into())
}

fn valid_date(date: i64) -> Result<i64, String> {
    (-MAX_JS_DATE..=MAX_JS_DATE)
        .contains(&date)
        .then_some(date)
        .ok_or_else(|| INVALID_DATE.into())
}

fn new_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| WRITE_ERROR)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn write_items(path: &Path, items: &[Item]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        crate::platform::ensure_private_dir(dir)?;
    }
    let bytes = serde_json::to_vec(items).map_err(std::io::Error::other)?;
    let suffix = new_id().map_err(std::io::Error::other)?;
    let temp = path.with_extension(format!("json.coucou-{suffix}"));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temp)?;
    let written = file.write_all(&bytes).and_then(|()| file.sync_all());
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&temp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn schedule(items: &[Item], now: i64) -> (Vec<String>, Option<i64>) {
    let mut due = Vec::new();
    let mut next = None;
    for item in items.iter().filter(|item| item.completed_at.is_none()) {
        if item.due_at <= now {
            due.push(item.id.clone());
        } else {
            next = Some(next.map_or(item.due_at, |date: i64| date.min(item.due_at)));
        }
    }
    (due, next)
}

fn now_ms() -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(now.as_millis()).unwrap_or(i64::MAX)
}

fn emit_change(app: &AppHandle) {
    for label in [crate::HUB_LABEL, crate::island::WINDOW_LABEL] {
        let _ = app.emit_to(label, EVENT, ());
    }
}

fn changed(app: &AppHandle, items: Vec<Item>) -> Result<Vec<Item>, String> {
    SCHEDULE_CHANGED.notify_one();
    emit_change(app);
    Ok(items)
}

/// Starts the scheduler after the island window exists, on the setup thread.
pub fn start(app: &AppHandle) {
    #[cfg(windows)]
    listen_for_clock_changes(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AgendaState>();
        let mut last_due = Vec::new();
        loop {
            let reschedule = SCHEDULE_CHANGED.notified();
            let Ok(items) = state.list() else {
                reschedule.await;
                continue;
            };
            let now = now_ms();
            let (due, next) = schedule(&items, now);
            if due != last_due {
                last_due = due;
                emit_change(&app);
            }
            if let Some(deadline) = next {
                let remaining =
                    Duration::from_millis(deadline.saturating_sub(now_ms()).max(0) as u64);
                tokio::select! {
                    () = reschedule => {},
                    () = tokio::time::sleep(remaining) => {},
                }
            } else {
                reschedule.await;
            }
        }
    });
}

#[cfg(windows)]
fn listen_for_clock_changes(app: &AppHandle) {
    use ::windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use ::windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use ::windows::Win32::UI::WindowsAndMessaging::{
        PBT_APMRESUMEAUTOMATIC, WM_NCDESTROY, WM_POWERBROADCAST, WM_TIMECHANGE,
    };

    unsafe extern "system" fn observe_clock(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        _: usize,
    ) -> LRESULT {
        if message == WM_TIMECHANGE
            || (message == WM_POWERBROADCAST && wparam.0 == PBT_APMRESUMEAUTOMATIC as usize)
        {
            SCHEDULE_CHANGED.notify_one();
        } else if message == WM_NCDESTROY {
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(observe_clock), subclass_id) };
        }
        unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
    }

    let Some(window) = app
        .get_webview_window(crate::island::WINDOW_LABEL)
        .or_else(|| app.get_webview_window(crate::HUB_LABEL))
    else {
        return;
    };
    let Ok(raw) = window.hwnd() else { return };
    // The setup thread owns the window. The subclass borrows no window or app data.
    let installed = unsafe { SetWindowSubclass(HWND(raw.0.cast()), Some(observe_clock), 1, 0) };
    if !installed.as_bool() {
        crate::log::line("agenda: could not observe Windows clock and power changes");
    }
}

fn authorize(window: &WebviewWindow) -> Result<(), String> {
    match window.label() {
        crate::island::WINDOW_LABEL | crate::HUB_LABEL => Ok(()),
        _ => Err("Abra a agenda pelo Coucou.".into()),
    }
}

#[tauri::command]
pub fn agenda_list(
    window: WebviewWindow,
    state: State<'_, AgendaState>,
) -> Result<Vec<Item>, String> {
    authorize(&window)?;
    state.list()
}

#[tauri::command]
pub fn agenda_save(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AgendaState>,
    input: Input,
) -> Result<Vec<Item>, String> {
    authorize(&window)?;
    changed(&app, state.save(input)?)
}

#[tauri::command]
pub fn agenda_complete(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AgendaState>,
    id: String,
) -> Result<Vec<Item>, String> {
    authorize(&window)?;
    changed(&app, state.complete(&id, now_ms())?)
}

#[tauri::command]
pub fn agenda_snooze(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AgendaState>,
    id: String,
    minutes: u32,
) -> Result<Vec<Item>, String> {
    authorize(&window)?;
    changed(&app, state.snooze(&id, minutes, now_ms())?)
}

#[tauri::command]
pub fn agenda_delete(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AgendaState>,
    id: String,
) -> Result<Vec<Item>, String> {
    authorize(&window)?;
    changed(&app, state.delete(&id)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let name = format!("coucou-agenda-test-{}", new_id().unwrap());
            Self(std::env::temp_dir().join(name))
        }

        fn store(&self) -> AgendaState {
            AgendaState::new(self.0.join("agenda.json"))
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            if let Ok(files) = std::fs::read_dir(&self.0) {
                for file in files.flatten() {
                    let _ = std::fs::remove_file(file.path());
                }
                let _ = std::fs::remove_dir(&self.0);
            }
        }
    }

    fn input(title: &str, due_at: i64) -> Input {
        Input {
            id: None,
            title: title.into(),
            due_at,
            note: "  anotações\npara depois  ".into(),
        }
    }

    #[test]
    fn reopening_recovers_due_and_pending_reminders_and_the_next_deadline() {
        let scratch = Scratch::new();
        let store = scratch.store();
        let future = store.save(input("Futuro", NOW + 25)).unwrap().remove(0);
        let completed = store.save(input("Concluído", NOW - 30)).unwrap().remove(0);
        store.complete(&completed.id, NOW - 20).unwrap();
        let due = store
            .save(input("  Vencido  ", NOW))
            .unwrap()
            .into_iter()
            .find(|item| item.title == "Vencido")
            .unwrap();
        drop(store);

        let items = scratch.store().list().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].completed_at, Some(NOW - 20));
        assert_eq!(items[1].note, "anotações\npara depois");
        assert_eq!(schedule(&items, NOW), (vec![due.id], Some(future.due_at)));
        assert_eq!(schedule(&items, NOW + 25).1, None);
    }

    #[test]
    fn snoozing_moves_both_pending_and_overdue_reminders_later() {
        let scratch = Scratch::new();
        let store = scratch.store();
        let first = store.save(input("Vencido", NOW - 25)).unwrap().remove(0);
        let second = store.save(input("Futuro", NOW + 25)).unwrap().remove(1);
        store.snooze(&first.id, 10, NOW).unwrap();
        store.snooze(&second.id, 10, NOW).unwrap();
        let items = scratch.store().list().unwrap();
        assert_eq!(items[0].due_at, NOW + 600_000);
        assert_eq!(items[1].due_at, NOW + 600_025);
        assert_eq!(schedule(&items, NOW), (Vec::new(), Some(NOW + 600_000)));
        store.complete(&first.id, NOW).unwrap();
        store.complete(&first.id, NOW + 1).unwrap();
        assert!(store.snooze(&first.id, 10, NOW + 2).is_err());
        assert_eq!(store.list().unwrap()[0].completed_at, Some(NOW));
    }

    #[test]
    fn saving_bad_input_or_reading_corrupt_data_leaves_the_file_untouched() {
        let scratch = Scratch::new();
        let store = scratch.store();
        let item = store.save(input("Manter", NOW)).unwrap().remove(0);
        let before = std::fs::read(&store.path).unwrap();
        assert!(store.save(input(" ", NOW)).is_err());
        assert!(store.save(input("Sem data", MAX_JS_DATE + 1)).is_err());
        assert!(store.snooze(&item.id, 0, NOW).is_err());
        assert_eq!(std::fs::read(&store.path).unwrap(), before);
        std::fs::write(&store.path, b"{invalid json").unwrap();
        assert!(store.list().is_err());
        assert!(store.save(input("Nova", NOW)).is_err());
        assert_eq!(std::fs::read(&store.path).unwrap(), b"{invalid json");
    }

    #[test]
    fn an_overdue_reminder_can_be_edited_and_explicitly_deleted() {
        let scratch = Scratch::new();
        let store = scratch.store();
        let item = store.save(input("Pendente", 0)).unwrap().remove(0);
        let mut updated = input("Editado", NOW);
        updated.id = Some(item.id.clone());
        let edited = store.save(updated).unwrap().remove(0);
        assert_eq!(edited.id, item.id);
        assert_eq!(edited.title, "Editado");
        assert_eq!(edited.completed_at, None);
        store.delete(&item.id).unwrap();
        assert!(store.list().unwrap().is_empty());
    }

    #[test]
    fn edits_keep_identity_and_deletion_survives_reopening() {
        let scratch = Scratch::new();
        let store = scratch.store();
        let item = store.save(input("Original", NOW)).unwrap().remove(0);
        store.complete(&item.id, NOW + 20).unwrap();
        let mut updated = input("Editado", NOW + 30);
        updated.id = Some(item.id.clone());
        updated.note.clear();
        let edited = store.save(updated).unwrap().remove(0);
        assert_eq!(edited.id, item.id);
        assert_eq!(edited.title, "Editado");
        assert_eq!(edited.due_at, NOW + 30);
        assert_eq!(edited.note, "");
        assert_eq!(edited.completed_at, Some(NOW + 20));
        store.delete(&item.id).unwrap();
        assert!(scratch.store().list().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(&scratch.0).unwrap().count(), 1);
    }
}
