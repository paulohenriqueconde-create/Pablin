//! On-demand Windows controls. The island owns when to request a snapshot.

use serde::Serialize;
use tauri::AppHandle;

const WIFI_SETTINGS: &str = "ms-settings:network-wifi";
const BLUETOOTH_SETTINGS: &str = "ms-settings:bluetooth";
const FOCUS_SETTINGS: &str = "ms-settings:quiethours";

#[derive(Default, Serialize)]
pub struct SystemControls {
    wifi: Option<Wifi>,
    bluetooth: Option<Bluetooth>,
    volume: Option<Volume>,
    battery: Option<Battery>,
}

#[derive(Serialize)]
struct Wifi {
    enabled: Option<bool>,
    connected: bool,
    ssid: Option<String>,
}

#[derive(Serialize)]
struct Bluetooth {
    enabled: Option<bool>,
    connected: Option<u32>,
}

#[derive(Serialize)]
struct Volume {
    level: u8,
    muted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Battery {
    level: u8,
    plugged_in: bool,
}

#[cfg(windows)]
mod brightness;
#[cfg(windows)]
mod native;

#[tauri::command]
pub async fn get_system_controls() -> SystemControls {
    #[cfg(windows)]
    return native::blocking(native::snapshot).await;
    #[cfg(not(windows))]
    SystemControls::default()
}

#[tauri::command]
pub async fn get_screen_brightness() -> Option<u8> {
    #[cfg(windows)]
    return native::blocking(brightness::get).await;
    #[cfg(not(windows))]
    None
}

#[tauri::command]
pub async fn toggle_bluetooth(app: AppHandle) -> bool {
    #[cfg(windows)]
    if native::toggle_bluetooth(&app).await {
        return true;
    }
    #[cfg(not(windows))]
    let _ = app;
    open_settings(BLUETOOTH_SETTINGS).await
}

/// Wi-Fi uses Windows' own network settings to manage radio state and networks.
#[tauri::command]
pub async fn toggle_wifi() -> bool {
    open_settings(WIFI_SETTINGS).await
}

#[tauri::command]
pub async fn set_system_volume(level: Option<u8>, muted: Option<bool>) -> bool {
    #[cfg(windows)]
    return native::blocking(move || native::set_volume(level, muted)).await;
    #[cfg(not(windows))]
    {
        let _ = (level, muted);
        false
    }
}

#[tauri::command]
pub async fn set_screen_brightness(level: u8) -> bool {
    #[cfg(windows)]
    return native::blocking(move || brightness::set(level.min(100))).await;
    #[cfg(not(windows))]
    {
        let _ = level;
        false
    }
}

#[tauri::command]
pub async fn open_windows_settings_uri(uri: String) -> bool {
    match uri.as_str() {
        WIFI_SETTINGS => open_settings(WIFI_SETTINGS).await,
        BLUETOOTH_SETTINGS => open_settings(BLUETOOTH_SETTINGS).await,
        FOCUS_SETTINGS => open_settings(FOCUS_SETTINGS).await,
        _ => false,
    }
}

async fn open_settings(uri: &'static str) -> bool {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || crate::platform::open_shell_target(uri))
        .await
        .unwrap_or(false);
    #[cfg(not(windows))]
    {
        let _ = uri;
        false
    }
}
