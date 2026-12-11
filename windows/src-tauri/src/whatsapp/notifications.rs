use windows::UI::Notifications::Management::{UserNotificationListener, UserNotificationListenerAccessStatus};
use windows::UI::Notifications::{KnownNotificationBindings, NotificationKinds, UserNotification};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use super::model::Message;

fn whatsapp_toast(toast: &UserNotification) -> Option<(u32, i64)> {
    let app = toast.AppInfo().ok()?.AppUserModelId().ok()?.to_string_lossy().to_ascii_lowercase();
    if !app.starts_with("5319275a.whatsappdesktop_cv1g1gvanyjgm!") {
        return None;
    }
    Some((toast.Id().ok()?, toast.CreationTime().ok()?.UniversalTime))
}

pub(super) fn dismiss(name: String, group: bool, read: Vec<Message>, read_at: i64, next_unread: Option<i64>) {
    // The listener can block while Windows enumerates its toasts. Run only on read events.
    tauri::async_runtime::spawn_blocking(move || {
        struct ComScope(bool);
        impl Drop for ComScope {
            fn drop(&mut self) {
                if self.0 { unsafe { CoUninitialize() }; }
            }
        }
        let _com = ComScope(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
        let Ok(listener) = UserNotificationListener::Current() else { return };
        if listener.GetAccessStatus().ok() != Some(UserNotificationListenerAccessStatus::Allowed) { return }
        let Ok(toasts) = listener.GetNotificationsAsync(NotificationKinds::Toast).and_then(|op| op.get()) else { return };
        let Ok(template) = KnownNotificationBindings::ToastGeneric() else { return };
        for index in 0..toasts.Size().unwrap_or(0) {
            let Ok(toast) = toasts.GetAt(index) else { continue };
            let Some((id, created)) = whatsapp_toast(&toast) else { continue };
            let created_ms = (created - 116_444_736_000_000_000).div_euclid(10_000);
            // Identical text in a later unread message may belong to its still-pending toast.
            if created_ms > read_at || next_unread.is_some_and(|date| created_ms >= date) { continue }
            let Ok(elements) = toast.Notification().and_then(|n| n.Visual())
                .and_then(|v| v.GetBinding(&template)).and_then(|b| b.GetTextElements()) else { continue };
            let mut lines = (0..elements.Size().unwrap_or(0))
                .filter_map(|i| elements.GetAt(i).ok()?.Text().ok())
                .map(|s| s.to_string_lossy());
            if lines.next().is_none_or(|title| title.trim() != name.trim()) { continue }
            let body = lines.collect::<Vec<_>>().join("\n");
            let matches = read.iter().any(|m| {
                let text = m.text.trim();
                // The title and exact message preview identify the chat; time limits identical old copies.
                !text.is_empty() && (-2_000..=120_000).contains(&created_ms.saturating_sub(m.date)) &&
                    (body.trim() == text || (group && !m.sender_name.is_empty() &&
                        body.trim() == format!("{}: {text}", m.sender_name)))
            });
            if matches && listener.GetNotification(id).ok().and_then(|toast| whatsapp_toast(&toast)) == Some((id, created)) {
                let _ = listener.RemoveNotification(id);
            }
        }
    });
}
