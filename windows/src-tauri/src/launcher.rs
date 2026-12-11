//! Shortcuts saved by the user and opened explicitly from the island.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Url,
    Application,
    Folder,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Icon {
    Browser,
    Folder,
    Terminal,
    Code,
    Music,
    Game,
    Site,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Shortcut {
    id: String,
    name: String,
    kind: Kind,
    destination: String,
    icon: Icon,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct Preferences {
    enabled: bool,
    shortcuts: Vec<Shortcut>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            enabled: cfg!(windows),
            shortcuts: launcher_defaults(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Error {
    #[cfg(not(windows))]
    Unavailable,
    #[cfg(windows)]
    Disabled,
    #[cfg(windows)]
    MissingShortcut,
    #[cfg(windows)]
    InvalidShortcut,
    #[cfg(windows)]
    InvalidUrl,
    #[cfg(windows)]
    InvalidPath,
    #[cfg(windows)]
    MissingPath,
    #[cfg(windows)]
    WrongPathKind,
    #[cfg(windows)]
    OpenFailed,
    #[cfg(windows)]
    SaveFailed,
}

#[tauri::command]
pub fn launcher_defaults() -> Vec<Shortcut> {
    #[cfg(not(windows))]
    return Vec::new();
    #[cfg(windows)]
    vec![
        Shortcut {
            id: "browser".into(),
            name: "Browser".into(),
            kind: Kind::Url,
            destination: "https://www.google.com/".into(),
            icon: Icon::Browser,
        },
        Shortcut {
            id: "file-explorer".into(),
            name: "File Explorer".into(),
            kind: Kind::Folder,
            destination: std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into()),
            icon: Icon::Folder,
        },
    ]
}

#[tauri::command]
pub fn launcher_save(
    app: AppHandle,
    shared: State<'_, crate::Shared>,
    launcher: Preferences,
) -> Result<(), Error> {
    #[cfg(windows)]
    {
        use tauri::Emitter;

        let mut ids = std::collections::HashSet::new();
        for shortcut in &launcher.shortcuts {
            if shortcut.name.trim().is_empty()
                || shortcut.id.is_empty()
                || !ids.insert(&shortcut.id)
            {
                return Err(Error::InvalidShortcut);
            }
            windows::target(shortcut)?;
        }
        let updated = {
            let mut current = shared.settings.lock().unwrap();
            let mut next = current.clone();
            next.launcher = launcher;
            crate::settings::save(&next).map_err(|_| Error::SaveFailed)?;
            *current = next.clone();
            next
        };
        let _ = app.emit("settings-changed", updated);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, shared, launcher);
        Err(Error::Unavailable)
    }
}

#[tauri::command]
pub async fn launcher_open(shared: State<'_, crate::Shared>, id: String) -> Result<(), Error> {
    #[cfg(windows)]
    {
        let shortcut = {
            let settings = shared.settings.lock().unwrap();
            if !settings.launcher.enabled {
                return Err(Error::Disabled);
            }
            settings
                .launcher
                .shortcuts
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or(Error::MissingShortcut)?
        };
        tauri::async_runtime::spawn_blocking(move || windows::open(&shortcut))
            .await
            .map_err(|_| Error::OpenFailed)?
    }
    #[cfg(not(windows))]
    {
        let _ = (shared, id);
        Err(Error::Unavailable)
    }
}

#[tauri::command]
pub async fn launcher_pick(app: AppHandle, kind: Kind) -> Option<String> {
    #[cfg(windows)]
    {
        let (folder, title) = match kind {
            Kind::Url => return None,
            Kind::Folder => (true, crate::i18n::t("Choose a folder")),
            Kind::Application => (false, crate::i18n::t("Choose an application")),
        };
        tauri::async_runtime::spawn_blocking(move || {
            crate::platform::pick_launcher_destination(&app, folder, &title)
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(windows))]
    {
        let _ = (app, kind);
        None
    }
}

#[cfg(windows)]
mod windows {
    use super::{Error, Kind, Shortcut};
    use std::path::{Component, Path, Prefix};

    pub fn target(shortcut: &Shortcut) -> Result<String, Error> {
        let input = shortcut.destination.trim();
        if matches!(shortcut.kind, Kind::Url) {
            let scheme = input.split_once("://").map(|(scheme, _)| scheme);
            if !scheme
                .is_some_and(|s| s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("https"))
                || input.contains('\\')
                || input.chars().any(char::is_control)
            {
                return Err(Error::InvalidUrl);
            }
            let url = reqwest::Url::parse(input).map_err(|_| Error::InvalidUrl)?;
            if url.host().is_none() || !url.username().is_empty() || url.password().is_some() {
                return Err(Error::InvalidUrl);
            }
            return Ok(url.into());
        }

        let path = Path::new(input);
        let mut components = path.components();
        let drive = matches!(components.next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)));
        if !drive
            || components.next() != Some(Component::RootDir)
            || input
                .get(2..)
                .is_none_or(|rest| rest.contains([':', '<', '>', '"', '|', '?', '*']))
            || input.chars().any(char::is_control)
        {
            return Err(Error::InvalidPath);
        }
        if matches!(shortcut.kind, Kind::Application)
            && !path.extension().is_some_and(|ext| {
                ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("lnk")
            })
        {
            return Err(Error::WrongPathKind);
        }
        Ok(input.to_owned())
    }

    pub fn open(shortcut: &Shortcut) -> Result<(), Error> {
        let destination = target(shortcut)?;
        if !matches!(shortcut.kind, Kind::Url) {
            let metadata = std::fs::metadata(&destination).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    Error::MissingPath
                } else {
                    Error::OpenFailed
                }
            })?;
            let expected = if matches!(shortcut.kind, Kind::Folder) {
                metadata.is_dir()
            } else {
                metadata.is_file()
            };
            if !expected {
                return Err(Error::WrongPathKind);
            }
        }
        crate::platform::open_shell_target(&destination)
            .then_some(())
            .ok_or(Error::OpenFailed)
    }
}
