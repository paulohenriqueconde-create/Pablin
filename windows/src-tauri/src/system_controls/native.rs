use super::{Battery, Bluetooth, SystemControls, Volume, Wifi};
use std::collections::HashSet;
use std::ffi::c_void;
use std::future::IntoFuture;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::AppHandle;
use windows::core::{Interface, RuntimeType, GUID, HSTRING};
use windows::Devices::Bluetooth::{BluetoothConnectionStatus, BluetoothDevice, BluetoothLEDevice};
use windows::Devices::Enumeration::{DeviceInformation, DeviceInformationKind};
use windows::Devices::Radios::{Radio, RadioAccessStatus, RadioKind, RadioState};
use windows::Foundation::IPropertyValue;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Media::Audio::{
    eMultimedia, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::NetworkManagement::WiFi::{
    dot11_radio_state_off, dot11_radio_state_on, wlan_interface_state_connected,
    wlan_intf_opcode_current_connection, wlan_intf_opcode_radio_state, WlanCloseHandle,
    WlanEnumInterfaces, WlanFreeMemory, WlanOpenHandle, WlanQueryInterface,
    WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO, WLAN_INTERFACE_INFO_LIST, WLAN_INTF_OPCODE,
    WLAN_RADIO_STATE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows_collections::IIterable;
use windows_future::IAsyncOperation;

pub async fn blocking<T: Send + Default + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    tauri::async_runtime::spawn_blocking(move || {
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
    })
    .await
    .unwrap_or_default()
}

/// A driver or WinRT enumeration can stall. Cancel the operation on timeout,
/// and release the thread without holding up subsequent snapshots.
fn wait<T: RuntimeType>(op: IAsyncOperation<T>, timeout_ms: u64) -> Option<T> {
    let result = tokio::runtime::Handle::current().block_on(async {
        tokio::time::timeout(Duration::from_millis(timeout_ms), op.clone().into_future()).await
    });
    match result {
        Ok(result) => result.ok(),
        Err(_) => {
            let _ = op.Cancel();
            None
        }
    }
}

pub fn snapshot() -> SystemControls {
    SystemControls {
        wifi: wifi(),
        volume: volume(),
        battery: battery(),
        bluetooth: bluetooth(),
    }
}

struct WlanSession(HANDLE);

impl Drop for WlanSession {
    fn drop(&mut self) {
        unsafe { WlanCloseHandle(self.0, None) };
    }
}

struct WlanBuffer(*mut c_void);

impl Drop for WlanBuffer {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WlanFreeMemory(self.0) };
        }
    }
}

impl WlanSession {
    fn open() -> Option<Self> {
        let mut handle = HANDLE::default();
        let mut version = 0;
        let result = unsafe { WlanOpenHandle(2, None, &mut version, &mut handle) };
        (result == 0).then(|| Self(handle))
    }

    /// Callers pair each opcode with the structure documented for it.
    unsafe fn query<T: Copy>(&self, id: &GUID, opcode: WLAN_INTF_OPCODE) -> Option<T> {
        let mut size = 0;
        let mut data = WlanBuffer(ptr::null_mut());
        let result =
            unsafe { WlanQueryInterface(self.0, id, opcode, None, &mut size, &mut data.0, None) };
        if result != 0 || data.0.is_null() || (size as usize) < std::mem::size_of::<T>() {
            return None;
        }
        Some(unsafe { data.0.cast::<T>().read() })
    }
}

fn wifi() -> Option<Wifi> {
    let session = WlanSession::open()?;
    let mut list: *mut WLAN_INTERFACE_INFO_LIST = ptr::null_mut();
    let status = unsafe { WlanEnumInterfaces(session.0, None, &mut list) };
    let _list = WlanBuffer(list.cast());
    if status != 0 || list.is_null() {
        return None;
    }
    let count = unsafe { (*list).dwNumberOfItems } as usize;
    if count == 0 {
        return None;
    }
    // WLAN_INTERFACE_INFO_LIST ends in a variable-length array owned by WLAN.
    let interfaces: &[WLAN_INTERFACE_INFO] = unsafe {
        std::slice::from_raw_parts(ptr::addr_of!((*list).InterfaceInfo).cast::<_>(), count)
    };
    let mut enabled = None;
    let mut connected = false;
    let mut ssid = None;
    for interface in interfaces {
        let id = &interface.InterfaceGuid;
        if interface.isState == wlan_interface_state_connected {
            connected = true;
            if ssid.is_none() {
                // Windows can withhold the SSID under its location permissions.
                ssid = unsafe {
                    session.query::<WLAN_CONNECTION_ATTRIBUTES>(
                        id,
                        wlan_intf_opcode_current_connection,
                    )
                }
                .and_then(|connection| {
                    let ssid = connection.wlanAssociationAttributes.dot11Ssid;
                    let bytes = &ssid.ucSSID[..(ssid.uSSIDLength as usize).min(ssid.ucSSID.len())];
                    (!bytes.is_empty()).then(|| String::from_utf8_lossy(bytes).into_owned())
                });
            }
        }
        if connected || enabled == Some(true) {
            continue;
        }
        if let Some(radio) =
            unsafe { session.query::<WLAN_RADIO_STATE>(id, wlan_intf_opcode_radio_state) }
        {
            for phy in radio
                .PhyRadioState
                .iter()
                .take(radio.dwNumberOfPhys as usize)
            {
                if phy.dot11SoftwareRadioState == dot11_radio_state_on
                    && phy.dot11HardwareRadioState == dot11_radio_state_on
                {
                    enabled = Some(true);
                    break;
                }
                if phy.dot11SoftwareRadioState == dot11_radio_state_off
                    || phy.dot11HardwareRadioState == dot11_radio_state_off
                {
                    enabled = Some(false);
                }
            }
        }
    }
    Some(Wifi {
        enabled: if connected { Some(true) } else { enabled },
        connected,
        ssid,
    })
}

fn bluetooth_radios() -> Option<Vec<Radio>> {
    let radios = wait(Radio::GetRadiosAsync().ok()?, 700)?;
    Some(
        radios
            .into_iter()
            .filter(|radio| radio.Kind() == Ok(RadioKind::Bluetooth))
            .collect(),
    )
}

fn bluetooth() -> Option<Bluetooth> {
    let radios = bluetooth_radios()?;
    if radios.is_empty() {
        return None;
    }
    let states: Vec<_> = radios
        .iter()
        .filter_map(|radio| radio.State().ok())
        .collect();
    let enabled = if states.contains(&RadioState::On) {
        Some(true)
    } else if states.len() == radios.len()
        && states
            .iter()
            .all(|s| matches!(*s, RadioState::Off | RadioState::Disabled))
    {
        Some(false)
    } else {
        None
    };
    let connected = match enabled {
        Some(true) => connected_bluetooth_count(),
        Some(false) => Some(0),
        None => None,
    };
    Some(Bluetooth { enabled, connected })
}

fn connected_bluetooth_count() -> Option<u32> {
    let classic = BluetoothDevice::GetDeviceSelectorFromConnectionStatus(
        BluetoothConnectionStatus::Connected,
    )
    .ok()?;
    let le = BluetoothLEDevice::GetDeviceSelectorFromConnectionStatus(
        BluetoothConnectionStatus::Connected,
    )
    .ok()?;
    let selector = HSTRING::from(format!("({classic}) OR ({le})"));
    let container = HSTRING::from("System.Devices.Aep.ContainerId");
    let properties = IIterable::<HSTRING>::from(vec![container.clone()]);
    let op = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
        &selector,
        &properties,
        DeviceInformationKind::AssociationEndpoint,
    )
    .ok()?;
    let devices = wait(op, 1200)?;
    let mut containers = HashSet::new();
    let mut unidentified = 0;
    for device in devices {
        let id = device
            .Properties()
            .ok()
            .and_then(|props| props.Lookup(&container).ok())
            .and_then(|value| value.cast::<IPropertyValue>().ok())
            .and_then(|value| value.GetGuid().ok())
            .filter(|id| *id != GUID::default());
        if let Some(id) = id {
            containers.insert(id);
        } else {
            unidentified += 1;
        }
    }
    Some(containers.len() as u32 + unidentified)
}

static RADIO_ALLOWED: AtomicBool = AtomicBool::new(false);

pub async fn toggle_bluetooth(app: &AppHandle) -> bool {
    // Request consent from the UI thread, then let the worker wait for it.
    if !RADIO_ALLOWED.load(Ordering::Relaxed) {
        let (send, receive) = tokio::sync::oneshot::channel();
        if app
            .run_on_main_thread(move || {
                let _ = send.send(Radio::RequestAccessAsync());
            })
            .is_err()
        {
            return false;
        }
        let Ok(Ok(op)) = receive.await else {
            return false;
        };
        if !blocking(move || {
            op.get()
                .is_ok_and(|status| status == RadioAccessStatus::Allowed)
        })
        .await
        {
            return false;
        }
        RADIO_ALLOWED.store(true, Ordering::Relaxed);
    }
    let changed = blocking(change_bluetooth).await;
    if !changed {
        RADIO_ALLOWED.store(false, Ordering::Relaxed);
    }
    changed
}

fn change_bluetooth() -> bool {
    let Some(radios) = bluetooth_radios() else {
        return false;
    };
    let radios: Vec<_> = radios
        .into_iter()
        .filter_map(|radio| {
            let state = radio.State().ok()?;
            matches!(state, RadioState::On | RadioState::Off).then_some((radio, state))
        })
        .collect();
    if radios.is_empty() {
        return false;
    }
    let want = if radios.iter().any(|(_, state)| *state == RadioState::On) {
        RadioState::Off
    } else {
        RadioState::On
    };
    let mut success = want == RadioState::Off;
    for (radio, state) in radios {
        let applied = state == want
            || radio.SetStateAsync(want).ok().and_then(|op| wait(op, 1800))
                == Some(RadioAccessStatus::Allowed)
            || radio.State() == Ok(want);
        // Bluetooth appears on if any radio is on, and off when all are off.
        if want == RadioState::On {
            success |= applied;
        } else {
            success &= applied;
        }
    }
    success
}

fn endpoint() -> windows::core::Result<IAudioEndpointVolume> {
    unsafe {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        devices
            .GetDefaultAudioEndpoint(eRender, eMultimedia)?
            .Activate(CLSCTX_ALL, None)
    }
}

fn volume() -> Option<Volume> {
    let endpoint = endpoint().ok()?;
    unsafe {
        let scalar = endpoint.GetMasterVolumeLevelScalar().ok()?;
        let muted = endpoint.GetMute().ok()?.as_bool();
        Some(Volume {
            level: volume_percent(scalar),
            muted,
        })
    }
}

fn volume_percent(scalar: f32) -> u8 {
    (scalar.clamp(0.0, 1.0) * 100.0).round() as u8
}

pub fn set_volume(level: Option<u8>, muted: Option<bool>) -> bool {
    let Ok(endpoint) = endpoint() else {
        return false;
    };
    unsafe {
        let level_applied = level.is_none_or(|value| {
            let target = value.min(100);
            endpoint
                .SetMasterVolumeLevelScalar(f32::from(target) / 100.0, ptr::null())
                .is_ok()
                || endpoint.GetMasterVolumeLevelScalar().is_ok_and(|value| volume_percent(value) == target)
        });
        let mute_applied = muted.is_none_or(|value| {
            endpoint.SetMute(value, ptr::null()).is_ok()
                || endpoint.GetMute().is_ok_and(|state| state.as_bool() == value)
        });
        level_applied && mute_applied
    }
}

fn battery() -> Option<Battery> {
    let mut power = SYSTEM_POWER_STATUS::default();
    unsafe { GetSystemPowerStatus(&mut power) }.ok()?;
    if power.BatteryFlag & 128 != 0 || power.BatteryLifePercent > 100 {
        return None;
    }
    Some(Battery {
        level: power.BatteryLifePercent,
        plugged_in: power.ACLineStatus == 1,
    })
}
