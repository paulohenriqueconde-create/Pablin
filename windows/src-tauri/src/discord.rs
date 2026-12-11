use serde::{Deserialize, Serialize};
use std::hash::{DefaultHasher, Hash, Hasher};
use tauri::{AppHandle, State, WebviewWindow};

const ID: &str = "integration_discord";

#[cfg(windows)]
pub(crate) mod rpc;

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct VoiceShortcuts {
    disconnect: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VoiceAction { Mute, Deafen, Disconnect }

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceState {
    muted: Option<bool>,
    deafened: Option<bool>,
    rpc: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_applied: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shortcut_sent: Option<bool>,
}

#[cfg(windows)]
impl From<rpc::VoiceSettings> for VoiceState {
    fn from(state: rpc::VoiceSettings) -> Self {
        Self { muted: Some(state.muted), deafened: Some(state.deafened), rpc: true, ..Self::default() }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    pub monitor: bool,
    pub sound: bool,
    pub alerts: bool,
    pub mark_read_on_open: bool,
    pub voice_shortcuts: VoiceShortcuts,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            monitor: true,
            sound: true,
            alerts: true,
            mark_read_on_open: true,
            voice_shortcuts: VoiceShortcuts::default(),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Access {
    #[cfg(target_os = "windows")]
    Allowed,
    #[cfg(target_os = "windows")]
    Denied,
    #[cfg(target_os = "windows")]
    Unspecified,
    #[default]
    Unavailable,
}

#[derive(Default, Serialize)]
pub struct Status {
    running: bool,
    access: Access,
}

#[derive(Hash, Serialize)]
struct Notice {
    id: String,
    title: String,
    body: String,
    #[serde(rename = "createdAt")]
    created_at: i64,
}

#[derive(Default)]
struct Snapshot {
    status: Status,
    notices: Vec<Notice>,
}

#[derive(Serialize)]
pub struct SnapshotUpdate {
    status: Status,
    revision: String,
    /// Null when the renderer already holds this exact notification list.
    notices: Option<Vec<Notice>>,
}

impl Snapshot {
    fn into_update(self, known_revision: Option<&str>) -> SnapshotUpdate {
        let mut hasher = DefaultHasher::new();
        self.notices.hash(&mut hasher);
        let revision = format!("{:016x}", hasher.finish());
        let needs_notices = known_revision != Some(revision.as_str());
        SnapshotUpdate {
            status: self.status,
            revision,
            notices: needs_notices.then_some(self.notices),
        }
    }
}

#[tauri::command]
pub async fn discord_status() -> Status {
    #[cfg(target_os = "windows")]
    return tauri::async_runtime::spawn_blocking(|| windows_api::with_com(windows_api::status))
        .await
        .unwrap_or_default();
    #[cfg(not(target_os = "windows"))]
    Status::default()
}

#[tauri::command]
pub async fn discord_snapshot(
    shared: State<'_, crate::Shared>,
    known_revision: Option<String>,
) -> Result<SnapshotUpdate, String> {
    let monitoring = {
        let settings = shared.settings.lock().unwrap();
        settings.discord.monitor && settings.active_integrations.iter().any(|id| id == ID)
    };
    #[cfg(target_os = "windows")]
    if monitoring {
        return tauri::async_runtime::spawn_blocking(move || {
            windows_api::with_com(windows_api::snapshot).into_update(known_revision.as_deref())
        })
        .await
        .map_err(|err| err.to_string());
    }
    #[cfg(not(target_os = "windows"))]
    let _ = monitoring;
    Ok(Snapshot::default().into_update(known_revision.as_deref()))
}

#[tauri::command]
pub async fn discord_request_access(app: AppHandle) -> Status {
    #[cfg(target_os = "windows")]
    {
        use windows::UI::Notifications::Management::UserNotificationListener;
        let (send, receive) = tokio::sync::oneshot::channel();
        if app
            .run_on_main_thread(move || {
                let operation = UserNotificationListener::Current()
                    .and_then(|listener| listener.RequestAccessAsync());
                let _ = send.send(operation);
            })
            .is_ok()
        {
            if let Ok(Ok(operation)) = receive.await {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    windows_api::with_com(|| operation.get())
                })
                .await;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
    discord_status().await
}

#[tauri::command]
pub async fn discord_voice_action(
    app: AppHandle,
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    action: VoiceAction,
) -> Result<Option<VoiceState>, String> {
    if window.label() != crate::island::WINDOW_LABEL {
        return Ok(None);
    }
    let shortcut = {
        let settings = shared.settings.lock().unwrap();
        if !settings.active_integrations.iter().any(|id| id == ID) {
            return Ok(None);
        }
        match action {
            VoiceAction::Mute => "Ctrl+Alt+Shift+M".to_owned(),
            VoiceAction::Deafen => "Ctrl+Alt+Shift+D".to_owned(),
            VoiceAction::Disconnect => settings.discord.voice_shortcuts.disconnect.clone(),
        }
    };
    #[cfg(windows)]
    {
        if !matches!(action, VoiceAction::Disconnect) {
            match rpc::voice_action(&app, action).await {
                rpc::VoiceOutcome::Applied(state) => return Ok(Some(state.into())),
                rpc::VoiceOutcome::Unavailable => (),
                rpc::VoiceOutcome::Uncertain => return Err("Discord RPC did not confirm the voice change".into()),
            }
        }
        let state = tauri::async_runtime::spawn_blocking(move || windows_api::voice_action(action, &shortcut))
            .await
            .map_err(|err| err.to_string())??;
        if matches!(action, VoiceAction::Disconnect) {
            if let Some(state) = rpc::voice_state(&app).await {
                return Ok(Some(state.into()));
            }
        }
        return Ok(Some(state));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, shortcut);
        Ok(None)
    }
}

#[tauri::command]
pub async fn discord_voice_state(
    app: AppHandle,
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    allow_rpc: Option<bool>,
) -> Result<Option<VoiceState>, String> {
    if window.label() != crate::island::WINDOW_LABEL
        || !shared.settings.lock().unwrap().active_integrations.iter().any(|id| id == ID)
    {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        if allow_rpc.unwrap_or(true) {
            if let Some(state) = rpc::voice_state(&app).await {
                return Ok(Some(state.into()));
            }
        }
        return tauri::async_runtime::spawn_blocking(windows_api::voice_state)
            .await
            .map(Some)
            .map_err(|err| err.to_string());
    }
    #[cfg(not(windows))]
    {
        let _ = (app, allow_rpc);
        Ok(None)
    }
}

#[tauri::command]
pub async fn discord_clear_notifications(window: WebviewWindow, ids: Vec<String>) -> u32 {
    if window.label() != crate::island::WINDOW_LABEL || ids.is_empty() {
        return 0;
    }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || windows_api::with_com(|| windows_api::clear(&ids)))
        .await.unwrap_or_default();
    #[cfg(not(windows))]
    0
}

pub fn shutdown() {
    #[cfg(windows)]
    windows_api::restore_audio();
}

#[tauri::command]
pub fn discord_open() {
    #[cfg(target_os = "windows")]
    {
        let url = if crate::platform::handles_scheme("discord") {
            "discord://-/channels/@me"
        } else {
            "https://discord.com/channels/@me"
        };
        crate::platform::open_url(url);
    }
}

#[tauri::command]
pub fn discord_notification_settings() {
    #[cfg(target_os = "windows")]
    crate::platform::open_url("ms-settings:privacy-notifications");
}

#[cfg(target_os = "windows")]
mod windows_api {
    use super::{Access, Notice, Snapshot, Status, VoiceAction, VoiceState};
    use crate::platform::AppAudioSession;
    use std::collections::HashSet;
    use std::sync::{LazyLock, Mutex};
    use windows::core::HSTRING;
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator,
        MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    use windows::UI::Notifications::{
        KnownNotificationBindings, NotificationKinds, UserNotification,
    };

    pub fn with_com<T>(work: impl FnOnce() -> T) -> T {
        struct ComScope(bool);
        impl Drop for ComScope {
            fn drop(&mut self) {
                if self.0 {
                    unsafe { CoUninitialize() };
                }
            }
        }

        let _com = ComScope(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() });
        work()
    }

    // Filter by the desktop installers' AppUserModelIDs before reading any toast text.
    const APP_IDS: [&str; 3] = [
        "com.squirrel.Discord.Discord",
        "com.squirrel.DiscordPTB.DiscordPTB",
        "com.squirrel.DiscordCanary.DiscordCanary",
    ];
    const EXES: [&str; 3] = ["Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"];

    fn running() -> bool {
        crate::platform::any_process_running(&EXES)
    }

    // Track render sessions Coucou muted so shutdown restores only its own changes.
    static MUTED_SESSIONS: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

    // Older saved local commands must never be sent to the foreground app.
    fn shortcut_keys(shortcut: &str) -> Option<(u16, bool, bool, bool)> {
        if shortcut.len() > 24 { return None; }
        let (modifiers, key) = shortcut.rsplit_once('+')?;
        let key = key.to_ascii_uppercase();
        let key = match key.as_bytes() {
            [key] if key.is_ascii_alphanumeric() => u16::from(*key),
            _ => {
                let digits = key.strip_prefix('F')?;
                if digits.starts_with('0') || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
                    return None;
                }
                0x6f + digits.parse::<u16>().ok().filter(|n| (1..=12).contains(n))?
            }
        };
        let (mut ctrl, mut shift, mut alt) = (false, false, false);
        for modifier in modifiers.split('+') {
            let on = match modifier {
                "Ctrl" => &mut ctrl,
                "Shift" => &mut shift,
                "Alt" => &mut alt,
                _ => return None,
            };
            if *on {
                return None;
            }
            *on = true;
        }
        let local_default = ctrl && shift && !alt && [b'D', b'L', b'M'].map(u16::from).contains(&key);
        (!local_default && !(alt && key == 0x73)).then_some((key, ctrl, shift, alt))
    }

    fn send_voice_shortcut(shortcut: &str) -> Option<bool> {
        shortcut_keys(shortcut).map(|(key, ctrl, shift, alt)| {
            running() && crate::platform::send_shortcut(key, ctrl, shift, alt)
        })
    }

    fn audio_devices() -> windows::core::Result<IMMDeviceEnumerator> {
        unsafe {
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        }
    }

    fn microphone(devices: &IMMDeviceEnumerator) -> Option<IAudioEndpointVolume> {
        unsafe {
            devices.GetDefaultAudioEndpoint(eCapture, eCommunications).ok()?
                .Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None).ok()
        }
    }

    fn microphone_mute(microphone: Option<&IAudioEndpointVolume>) -> Option<bool> {
        unsafe { microphone?.GetMute() }.ok().map(|mute| mute.as_bool())
    }

    fn audio_sessions(devices: &IMMDeviceEnumerator) -> Vec<AppAudioSession> {
        crate::platform::app_audio_sessions(devices, &EXES, false).unwrap_or_default()
    }

    fn output_mute(sessions: &[AppAudioSession]) -> Option<bool> {
        let mut complete = !sessions.is_empty();
        for session in sessions {
            match unsafe { session.volume.GetMute() } {
                Ok(muted) if !muted.as_bool() => return Some(false),
                Ok(_) => (),
                Err(_) => complete = false,
            }
        }
        complete.then_some(true)
    }

    fn set_output_mute(
        owned: &mut HashSet<String>,
        sessions: &[AppAudioSession],
        muted: bool,
        owned_only: bool,
    ) -> bool {
        let mut complete = true;
        for session in sessions {
            let Some(id) = session.instance_id() else {
                complete &= owned_only;
                continue;
            };
            if owned_only && !owned.contains(&id) {
                continue;
            }
            let Ok(current) = (unsafe { session.volume.GetMute() }) else {
                complete = false;
                continue;
            };
            if current.as_bool() != muted {
                let applied = unsafe { session.volume.SetMute(muted, std::ptr::null()) };
                let observed = unsafe { session.volume.GetMute() }.ok().map(|state| state.as_bool());
                if muted && (applied.is_ok() || observed == Some(true)) {
                    owned.insert(id.clone());
                }
                if observed != Some(muted) {
                    complete = false;
                    continue;
                }
            }
            if !muted {
                owned.remove(&id);
            }
        }
        complete
    }

    fn read_voice(mic: Option<&IAudioEndpointVolume>, sessions: &[AppAudioSession]) -> VoiceState {
        VoiceState { muted: microphone_mute(mic), deafened: output_mute(sessions), ..VoiceState::default() }
    }

    pub fn voice_state() -> VoiceState {
        let _audio = MUTED_SESSIONS.lock().unwrap_or_else(|err| err.into_inner());
        with_com(|| {
            let Ok(devices) = audio_devices() else { return VoiceState::default() };
            read_voice(microphone(&devices).as_ref(), &audio_sessions(&devices))
        })
    }

    pub fn voice_action(action: VoiceAction, shortcut: &str) -> Result<VoiceState, String> {
        let mut owned = MUTED_SESSIONS.lock().unwrap_or_else(|err| err.into_inner());
        let disconnect = matches!(action, VoiceAction::Disconnect);
        if disconnect {
            let reserved = matches!(shortcut_keys(shortcut), Some((key, true, true, true))
                if [b'D', b'M'].map(u16::from).contains(&key));
            if reserved || send_voice_shortcut(shortcut) != Some(true) {
                return Err("Dedicated Discord shortcut is unavailable".into());
            }
        }
        with_com(|| {
            let devices = audio_devices().ok();
            let mic = devices.as_ref().and_then(microphone);
            let microphone_applied = matches!(action, VoiceAction::Mute)
                && mic.as_ref().is_some_and(|mic| {
                    let Some(current) = microphone_mute(Some(mic)) else { return false };
                    let _ = unsafe { mic.SetMute(!current, std::ptr::null()) };
                    microphone_mute(Some(mic)) == Some(!current)
                });
            let sessions = devices.as_ref().map(audio_sessions).unwrap_or_default();
            let audio_applied = match action {
                VoiceAction::Mute => Some(microphone_applied),
                VoiceAction::Deafen => Some(output_mute(&sessions).is_some_and(|muted| {
                    set_output_mute(&mut owned, &sessions, !muted, false)
                })),
                VoiceAction::Disconnect => {
                    set_output_mute(&mut owned, &sessions, false, true);
                    None
                }
            };
            let shortcut_sent = if disconnect { None } else { send_voice_shortcut(shortcut) };
            Ok(VoiceState { audio_applied, shortcut_sent, ..read_voice(mic.as_ref(), &sessions) })
        })
    }

    pub fn restore_audio() {
        let mut owned = MUTED_SESSIONS.lock().unwrap_or_else(|err| err.into_inner());
        if !owned.is_empty() {
            with_com(|| {
                if let Ok(devices) = audio_devices() {
                    set_output_mute(&mut owned, &audio_sessions(&devices), false, true);
                }
            });
        }
    }

    pub fn clear(ids: &[String]) -> u32 {
        let Ok(listener) = UserNotificationListener::Current() else { return 0 };
        if access(&listener) != Access::Allowed {
            return 0;
        }
        ids.iter().take(50).filter_map(|key| {
            let (created, id) = key.split_once(':')?;
            let identity = (created.parse::<i64>().ok()?, id.parse::<u32>().ok()?);
            let toast = listener.GetNotification(identity.1).ok()?;
            // IDs can be reused by Windows. Verify both the app and creation time before removing.
            (metadata(&toast)? == identity && listener.RemoveNotification(identity.1).is_ok()).then_some(())
        }).count() as u32
    }

    fn access(listener: &UserNotificationListener) -> Access {
        match listener.GetAccessStatus() {
            Ok(UserNotificationListenerAccessStatus::Allowed) => Access::Allowed,
            Ok(UserNotificationListenerAccessStatus::Denied) => Access::Denied,
            Ok(UserNotificationListenerAccessStatus::Unspecified) => Access::Unspecified,
            _ => Access::Unavailable,
        }
    }

    pub fn status() -> Status {
        Status {
            running: running(),
            access: UserNotificationListener::Current()
                .map(|listener| access(&listener))
                .unwrap_or_default(),
        }
    }

    pub fn snapshot() -> Snapshot {
        let mut status = Status {
            running: running(),
            access: Access::Unavailable,
        };
        let Ok(listener) = UserNotificationListener::Current() else {
            return Snapshot {
                status,
                notices: Vec::new(),
            };
        };
        status.access = access(&listener);
        if status.access != Access::Allowed {
            return Snapshot {
                status,
                notices: Vec::new(),
            };
        }
        // Polling works with the unpackaged Windows installer as well.
        match listener
            .GetNotificationsAsync(NotificationKinds::Toast)
            .and_then(|op| op.get())
        {
            Ok(toasts) => {
                // Sort only IDs and timestamps. Resolve text for the newest valid toasts
                // we can actually display, even when Windows holds a much longer backlog.
                let mut candidates: Vec<_> = (0..toasts.Size().unwrap_or(0))
                    .filter_map(|i| {
                        let (created, id) = metadata(&toasts.GetAt(i).ok()?)?;
                        Some((created, id, i))
                    })
                    .collect();
                candidates.sort_unstable_by(|a, b| {
                    b.0.cmp(&a.0)
                        .then_with(|| a.1.cmp(&b.1))
                });
                let notices = KnownNotificationBindings::ToastGeneric()
                    .map(|binding| {
                        candidates
                            .into_iter()
                            .filter_map(|(created, id, i)| {
                                notice(toasts.GetAt(i).ok()?, &binding, created, id)
                            })
                            .take(50)
                            .collect()
                    })
                    .unwrap_or_default();
                Snapshot { status, notices }
            }
            Err(_) => {
                status.access = Access::Unavailable;
                Snapshot {
                    status,
                    notices: Vec::new(),
                }
            }
        }
    }

    fn metadata(toast: &UserNotification) -> Option<(i64, u32)> {
        let app_id = toast.AppInfo().ok()?.AppUserModelId().ok()?;
        if !APP_IDS
            .iter()
            .any(|id| crate::platform::wide_eq_ignore_ascii_case(&app_id, id))
        {
            return None;
        }
        Some((toast.CreationTime().ok()?.UniversalTime, toast.Id().ok()?))
    }

    fn notice(
        toast: UserNotification,
        template: &HSTRING,
        created: i64,
        id: u32,
    ) -> Option<Notice> {
        let visual = toast.Notification().ok()?.Visual().ok()?;
        let binding = visual.GetBinding(template).ok()?;
        let elements = binding.GetTextElements().ok()?;
        let mut lines = (0..elements.Size().ok()?)
            .filter_map(|i| elements.GetAt(i).ok()?.Text().ok())
            .map(|text| text.to_string_lossy())
            .filter(|text| !text.trim().is_empty());
        let title = lines.next()?;
        let mut body = String::new();
        for line in lines {
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str(&line);
        }
        let id = format!("{created}:{id}");
        let created_at = (created - 116_444_736_000_000_000).div_euclid(10_000);
        Some(Notice {
            id,
            title,
            body,
            created_at,
        })
    }
}
