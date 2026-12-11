use std::ffi::{c_void, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use windows::core::{s, w, BSTR, PCSTR, PCWSTR};
use windows::Win32::Foundation::{FreeLibrary, HMODULE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoTaskMemFree, CoUninitialize,
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
    RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY,
    WBEM_FLAG_RETURN_IMMEDIATELY,
};
use windows::Win32::UI::Shell::{FOLDERID_ProgramFilesX64, SHGetKnownFolderPath, KF_FLAG_DEFAULT};

pub(super) struct Sampler {
    nvml: Option<Nvml>,
    wmi: Option<Wmi>,
    probed_wmi: bool,
}

impl Sampler {
    pub(super) fn new() -> Self {
        Self {
            nvml: Nvml::load(),
            wmi: None,
            probed_wmi: false,
        }
    }

    pub(super) fn sample(&mut self) -> (Option<f64>, Option<f64>) {
        if !self.probed_wmi {
            self.probed_wmi = true;
            self.wmi = Wmi::connect();
        }
        let nvidia = self.nvml.as_ref().and_then(Nvml::hottest);
        let (cpu, gpu) = self
            .wmi
            .as_mut()
            .map_or((None, None), |wmi| wmi.sample(nvidia.is_none()));
        (cpu, nvidia.or(gpu))
    }
}

type Device = *mut c_void;
type Init = unsafe extern "C" fn() -> i32;
type GetCount = unsafe extern "C" fn(*mut u32) -> i32;
type GetHandle = unsafe extern "C" fn(u32, *mut Device) -> i32;
type GetTemperature = unsafe extern "C" fn(Device, u32, *mut u32) -> i32;

struct Library(HMODULE);

impl Library {
    fn nvml() -> Option<Self> {
        unsafe {
            // DCH installs in System32; standard drivers use the NVIDIA NVSMI folder.
            if let Ok(module) = LoadLibraryExW(w!("nvml.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) {
                return Some(Self(module));
            }
            let folder =
                SHGetKnownFolderPath(&FOLDERID_ProgramFilesX64, KF_FLAG_DEFAULT, None).ok()?;
            let path = PathBuf::from(OsString::from_wide(folder.as_wide()))
                .join(r"NVIDIA Corporation\NVSMI\nvml.dll");
            CoTaskMemFree(Some(folder.0.cast()));
            let path = path
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect::<Vec<_>>();
            LoadLibraryExW(
                PCWSTR(path.as_ptr()),
                None,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
            .ok()
            .map(Self)
        }
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        let _ = unsafe { FreeLibrary(self.0) };
    }
}

struct Nvml {
    _dll: Library,
    shutdown: Init,
    temperature: GetTemperature,
    devices: Vec<Device>,
}

impl Nvml {
    fn load() -> Option<Self> {
        unsafe {
            let dll = Library::nvml()?;
            let symbol = |name: PCSTR| GetProcAddress(dll.0, name);
            // The four function signatures match the NVML C ABI.
            let init: Init = std::mem::transmute(symbol(s!("nvmlInit_v2"))?);
            let shutdown: Init = std::mem::transmute(symbol(s!("nvmlShutdown"))?);
            let count: GetCount = std::mem::transmute(symbol(s!("nvmlDeviceGetCount_v2"))?);
            let handle: GetHandle =
                std::mem::transmute(symbol(s!("nvmlDeviceGetHandleByIndex_v2"))?);
            let temperature: GetTemperature =
                std::mem::transmute(symbol(s!("nvmlDeviceGetTemperature"))?);
            if init() != 0 {
                return None;
            }
            let mut this = Self {
                _dll: dll,
                shutdown,
                temperature,
                devices: Vec::new(),
            };
            let mut len = 0;
            if count(&mut len) != 0 {
                return None;
            }
            for index in 0..len.min(32) {
                let mut device = std::ptr::null_mut();
                if handle(index, &mut device) == 0 && !device.is_null() {
                    this.devices.push(device);
                }
            }
            Some(this)
        }
    }

    fn hottest(&self) -> Option<f64> {
        self.devices
            .iter()
            .filter_map(|&device| {
                let mut celsius = 0;
                (unsafe { (self.temperature)(device, 0, &mut celsius) } == 0)
                    .then(|| valid(f64::from(celsius)))
                    .flatten()
            })
            .reduce(f64::max)
    }
}

impl Drop for Nvml {
    fn drop(&mut self) {
        unsafe {
            (self.shutdown)();
        }
    }
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

struct Wmi {
    hardware: Vec<Probe>,
    acpi: Option<Probe>,
    _apartment: Apartment,
}

struct Probe {
    service: IWbemServices,
    retry_at: Option<Instant>,
}

impl Probe {
    fn new(service: IWbemServices) -> Self {
        Self {
            service,
            retry_at: None,
        }
    }

    fn query(&mut self, query: &str, read: impl FnMut(&IWbemClassObject)) {
        if self.retry_at.is_some_and(|time| Instant::now() < time) {
            return;
        }
        self.retry_at = (!read_rows(&self.service, query, read))
            .then(|| Instant::now() + Duration::from_secs(30));
    }
}

impl Wmi {
    fn connect() -> Option<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().ok()?;
        }
        let apartment = Apartment;
        let locator: IWbemLocator =
            unsafe { CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER) }.ok()?;
        let hardware = ["ROOT\\LibreHardwareMonitor", "ROOT\\OpenHardwareMonitor"]
            .into_iter()
            .filter_map(|namespace| service(&locator, namespace).map(Probe::new))
            .collect();
        let acpi = service(&locator, "ROOT\\WMI").map(Probe::new);
        Some(Self {
            hardware,
            acpi,
            _apartment: apartment,
        })
    }

    fn sample(&mut self, need_gpu: bool) -> (Option<f64>, Option<f64>) {
        let mut cpu = None::<f64>;
        let mut gpu = None::<f64>;
        for source in &mut self.hardware {
            source.query(
                "SELECT Identifier, Value FROM Sensor WHERE SensorType = 'Temperature'",
                |row| {
                    let Some(name) = property(row, w!("Identifier"))
                        .and_then(|value| BSTR::try_from(&value).ok())
                    else {
                        return;
                    };
                    let Some(value) = property(row, w!("Value"))
                        .and_then(|value| f64::try_from(&value).ok())
                        .and_then(valid)
                    else {
                        return;
                    };
                    let name = name.to_string().to_ascii_lowercase();
                    if name.starts_with("/intelcpu/")
                        || name.starts_with("/amdcpu/")
                        || name.starts_with("/cpu/")
                    {
                        cpu = Some(cpu.map_or(value, |previous| previous.max(value)));
                    } else if need_gpu && (name.starts_with("/gpu-") || name.starts_with("/gpu/")) {
                        gpu = Some(gpu.map_or(value, |previous| previous.max(value)));
                    }
                },
            );
        }
        if let Some(source) = self.acpi.as_mut().filter(|_| cpu.is_none()) {
            source.query(
                "SELECT InstanceName, CurrentTemperature FROM MSAcpi_ThermalZoneTemperature",
                |row| {
                    let Some(zone) = property(row, w!("InstanceName"))
                        .and_then(|value| BSTR::try_from(&value).ok())
                    else {
                        return;
                    };
                    // A generic motherboard zone must not be labelled as the CPU temperature.
                    if !zone.to_string().to_ascii_lowercase().contains("cpu") {
                        return;
                    }
                    if let Some(value) = property(row, w!("CurrentTemperature"))
                        .and_then(|value| u32::try_from(&value).ok())
                        .and_then(|value| valid(f64::from(value) / 10.0 - 273.15))
                    {
                        cpu = Some(cpu.map_or(value, |previous| previous.max(value)));
                    }
                },
            );
        }
        (cpu, gpu)
    }
}

fn valid(value: f64) -> Option<f64> {
    (-20.0..=130.0).contains(&value).then_some(value)
}

fn service(locator: &IWbemLocator, namespace: &str) -> Option<IWbemServices> {
    let empty = BSTR::new();
    unsafe {
        let service = locator
            .ConnectServer(
                &BSTR::from(namespace),
                &empty,
                &empty,
                &empty,
                0,
                &empty,
                None,
            )
            .ok()?;
        CoSetProxyBlanket(
            &service,
            RPC_C_AUTHN_WINNT,
            RPC_C_AUTHZ_NONE,
            PCWSTR::null(),
            RPC_C_AUTHN_LEVEL_CALL,
            RPC_C_IMP_LEVEL_IMPERSONATE,
            None,
            EOAC_NONE,
        )
        .ok()?;
        Some(service)
    }
}

fn read_rows(
    service: &IWbemServices,
    query: &str,
    mut read: impl FnMut(&IWbemClassObject),
) -> bool {
    let Ok(rows) = (unsafe {
        service.ExecQuery(
            &BSTR::from("WQL"),
            &BSTR::from(query),
            WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
            None,
        )
    }) else {
        return false;
    };
    let mut batch = [const { None }; 32];
    let mut returned = 0;
    if unsafe { rows.Next(110, &mut batch, &mut returned).ok() }.is_err() || returned == 0 {
        return false;
    }
    for row in batch.into_iter().flatten() {
        read(&row);
    }
    true
}

fn property(object: &IWbemClassObject, name: PCWSTR) -> Option<VARIANT> {
    let mut value = VARIANT::default();
    unsafe { object.Get(name, 0, &mut value, None, None) }.ok()?;
    Some(value)
}
