use super::{ended, report, Phase};
use tauri::AppHandle;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::Management::{
    UserNotificationListener, UserNotificationListenerAccessStatus,
};
use windows::UI::Notifications::{
    KnownNotificationBindings, UserNotification, UserNotificationChangedEventArgs,
    UserNotificationChangedKind,
};

struct Subscription {
    listener: UserNotificationListener,
    cookie: i64,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let _ =
            super::automation::with_com(|| self.listener.RemoveNotificationChanged(self.cookie));
    }
}

pub(super) async fn run(app: AppHandle, generation: u64) {
    let Ok(Some(subscription)) = tauri::async_runtime::spawn_blocking(move || {
        super::automation::with_com(|| {
            let listener = UserNotificationListener::Current().ok()?;
            if listener.GetAccessStatus().ok()? != UserNotificationListenerAccessStatus::Allowed {
                return None;
            }
            let event = TypedEventHandler::<
                UserNotificationListener,
                UserNotificationChangedEventArgs,
            >::new(move |listener, args| {
                let (Some(listener), Some(args)) = (listener.as_ref(), args.as_ref()) else {
                    return Ok(());
                };
                if let (Ok(id), Ok(change)) = (args.UserNotificationId(), args.ChangeKind()) {
                    if change == UserNotificationChangedKind::Added {
                        if let Ok(toast) = listener.GetNotification(id) {
                            if let Some(label) = call_toast(&toast) {
                                report(
                                    &app,
                                    generation,
                                    Phase::Ringing,
                                    label,
                                    None,
                                    None,
                                    Some(id),
                                );
                            }
                        }
                    } else if change == UserNotificationChangedKind::Removed {
                        ended(&app, generation, None, Some(id));
                    }
                }
                Ok(())
            });
            let cookie = listener.NotificationChanged(&event).ok()?;
            Some(Subscription { listener, cookie })
        })
    })
    .await
    else {
        return;
    };
    // Keep the registration alive until the integration is disabled. There is no snapshot polling.
    std::future::pending::<()>().await;
    drop(subscription);
}

fn call_toast(toast: &UserNotification) -> Option<String> {
    let app = toast.AppInfo().ok()?;
    let aumid = app.AppUserModelId().ok()?.to_string().to_ascii_lowercase();
    let name = app
        .DisplayInfo()
        .ok()?
        .DisplayName()
        .ok()?
        .to_string()
        .to_ascii_lowercase();
    let browser = ["chrome", "edge", "firefox", "brave", "vivaldi", "opera"];
    if !browser
        .iter()
        .any(|brand| aumid.contains(brand) || name.contains(brand))
    {
        return None;
    }

    let binding = KnownNotificationBindings::ToastGeneric().ok()?;
    let visual = toast
        .Notification()
        .ok()?
        .Visual()
        .ok()?
        .GetBinding(&binding)
        .ok()?;
    let text = visual.GetTextElements().ok()?;
    let lines: Vec<_> = (0..text.Size().ok()?.min(8))
        .filter_map(|i| text.GetAt(i).ok()?.Text().ok().map(|s| s.to_string()))
        .collect();
    let attribution_matches = |word: &str| {
        word.eq_ignore_ascii_case("manager.opens.com.br")
            || reqwest::Url::parse(word).is_ok_and(|url| {
                url.scheme() == "https" && url.host_str() == Some("manager.opens.com.br")
            })
    };
    if !lines
        .iter()
        .chain(std::iter::once(&name))
        .any(|line| attribution_matches(line.trim().trim_matches(['(', ')', '[', ']'])))
    {
        return None;
    }
    let incoming = [
        "chamada recebida",
        "ligação recebida",
        "recebendo ligação",
        "incoming call",
        "chamada entrante",
    ];
    let ringing = lines.iter().any(|line| {
        let line = line.to_lowercase();
        // The browser notification for a SIP invitation uses this title.
        (line.trim().trim_end_matches('!') == "nova ligação"
            || incoming.iter().any(|phrase| line.contains(phrase)))
            && !["não atendida", "perdida", "missed"]
                .iter()
                .any(|phrase| line.contains(phrase))
    });
    if !ringing {
        return None;
    }
    let number = lines
        .iter()
        .filter(|line| {
            !line.contains("opens.com.br")
                && line.bytes().filter(u8::is_ascii_digit).take(3).count() == 3
        })
        .filter_map(|line| {
            line.split_inclusive(|c: char| !c.is_ascii_digit() && !"+()- .".contains(c))
                .map(|part| {
                    part.trim_matches(|c: char| {
                        !c.is_ascii_digit() && !c.is_ascii_whitespace() && !"+()-".contains(c)
                    })
                    .trim()
                })
                .find(|part| (3..=20).contains(&part.bytes().filter(u8::is_ascii_digit).count()))
                .map(str::to_owned)
        })
        .next()
        .unwrap_or_default();
    Some(number)
}
