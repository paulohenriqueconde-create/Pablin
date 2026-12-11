use std::sync::Mutex;
use windows::core::{w, BOOL, BSTR, PCWSTR};
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
    GetPhysicalMonitorsFromHMONITOR, SetMonitorBrightness, PHYSICAL_MONITOR,
};
use windows::Win32::Foundation::{HANDLE, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, MonitorFromPoint, HDC, HMONITOR, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoSetProxyBlanket, CLSCTX_INPROC_SERVER, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
    RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY,
    WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_FLAG_RETURN_WBEM_COMPLETE,
};

// A snapshot and slider drag can arrive on different blocking workers.
static DISPLAY_IO: Mutex<()> = Mutex::new(());

pub fn get() -> Option<u8> {
    let _io = DISPLAY_IO.lock().unwrap_or_else(|error| error.into_inner());
    service().as_ref().and_then(get_wmi).or_else(get_ddc)
}

pub fn set(level: u8) -> bool {
    let _io = DISPLAY_IO.lock().unwrap_or_else(|error| error.into_inner());
    set_wmi(level).unwrap_or_else(|| set_ddc(level))
}

fn service() -> Option<IWbemServices> {
    unsafe {
        let locator: IWbemLocator =
            CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER).ok()?;
        let empty = BSTR::new();
        let service = locator
            .ConnectServer(
                &BSTR::from("ROOT\\WMI"),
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

fn query_active(service: &IWbemServices, query: &str) -> Option<IWbemClassObject> {
    unsafe {
        let objects = service
            .ExecQuery(
                &BSTR::from("WQL"),
                &BSTR::from(query),
                WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                None,
            )
            .ok()?;
        let mut row = [None];
        let mut returned = 0;
        objects.Next(650, &mut row, &mut returned).ok().ok()?;
        row[0].take()
    }
}

fn property(object: &IWbemClassObject, name: PCWSTR) -> Option<VARIANT> {
    let mut value = VARIANT::default();
    unsafe { object.Get(name, 0, &mut value, None, None) }.ok()?;
    Some(value)
}

fn get_wmi(service: &IWbemServices) -> Option<u8> {
    let monitor = query_active(
        service,
        "SELECT CurrentBrightness FROM WmiMonitorBrightness WHERE Active=TRUE",
    )?;
    let value = property(&monitor, w!("CurrentBrightness"))?;
    let level = u16::try_from(&value).ok()?;
    (level <= 100).then_some(level as u8)
}

fn set_wmi(level: u8) -> Option<bool> {
    let service = service()?;
    let monitor = query_active(
        &service,
        "SELECT * FROM WmiMonitorBrightnessMethods WHERE Active=TRUE",
    )?;
    Some(write_wmi(&service, &monitor, level).is_some() || get_wmi(&service) == Some(level))
}

fn write_wmi(service: &IWbemServices, monitor: &IWbemClassObject, level: u8) -> Option<()> {
    let path = BSTR::try_from(&property(monitor, w!("__PATH"))?).ok()?;
    let mut class = None;
    let mut signature = None;
    let mut output = None;
    unsafe {
        service
            .GetObject(
                &BSTR::from("WmiMonitorBrightnessMethods"),
                WBEM_FLAG_RETURN_WBEM_COMPLETE,
                None,
                Some(&mut class),
                None,
            )
            .ok()?;
        class?
            .GetMethod(
                w!("WmiSetBrightness"),
                0,
                &mut signature,
                std::ptr::null_mut(),
            )
            .ok()?;
        let input = signature?.SpawnInstance(0).ok()?;
        input.Put(w!("Timeout"), 0, &VARIANT::from(0i32), 0).ok()?;
        input
            .Put(w!("Brightness"), 0, &VARIANT::from(level), 0)
            .ok()?;
        service
            .ExecMethod(
                &path,
                &BSTR::from("WmiSetBrightness"),
                WBEM_FLAG_RETURN_WBEM_COMPLETE,
                None,
                &input,
                Some(&mut output),
                None,
            )
            .ok()?;
    }
    let status = property(&output?, w!("ReturnValue"))?;
    (u32::try_from(&status).ok()? == 0).then_some(())
}

fn displays() -> Vec<HMONITOR> {
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _dc: HDC,
        _rect: *mut RECT,
        context: LPARAM,
    ) -> BOOL {
        let monitors = unsafe { &mut *(context.0 as *mut Vec<HMONITOR>) };
        monitors.push(monitor);
        true.into()
    }

    let mut monitors = Vec::new();
    let context = LPARAM((&mut monitors as *mut Vec<HMONITOR>) as isize);
    let primary = unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(collect), context);
        MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY)
    };
    if let Some(index) = monitors.iter().position(|monitor| *monitor == primary) {
        monitors.swap(0, index);
    }
    monitors
}

struct PhysicalMonitors(Vec<PHYSICAL_MONITOR>);

impl PhysicalMonitors {
    fn open(monitor: HMONITOR) -> Option<Self> {
        let mut count = 0;
        unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(monitor, &mut count) }.ok()?;
        if count == 0 {
            return None;
        }
        let mut monitors = vec![PHYSICAL_MONITOR::default(); count as usize];
        unsafe { GetPhysicalMonitorsFromHMONITOR(monitor, &mut monitors) }.ok()?;
        Some(Self(monitors))
    }

    fn brightness(&self) -> impl Iterator<Item = DisplayBrightness> + '_ {
        self.0
            .iter()
            .filter_map(|monitor| DisplayBrightness::read(monitor.hPhysicalMonitor))
    }
}

impl Drop for PhysicalMonitors {
    fn drop(&mut self) {
        let _ = unsafe { DestroyPhysicalMonitors(&self.0) };
    }
}

struct DisplayBrightness {
    handle: HANDLE,
    min: u32,
    current: u32,
    max: u32,
}

impl DisplayBrightness {
    fn read(handle: HANDLE) -> Option<Self> {
        let (mut min, mut current, mut max) = (0, 0, 0);
        let read = unsafe { GetMonitorBrightness(handle, &mut min, &mut current, &mut max) };
        (read != 0 && min < max).then_some(Self { handle, min, current, max })
    }

    fn percent(&self) -> u8 {
        let range = u64::from(self.max - self.min);
        let current = u64::from(self.current.clamp(self.min, self.max) - self.min);
        ((100 * current + range / 2) / range) as u8
    }

    fn set(&self, level: u8) -> bool {
        let range = u64::from(self.max - self.min);
        let target = self.min + ((range * u64::from(level) + 50) / 100) as u32;
        self.current == target || unsafe { SetMonitorBrightness(self.handle, target) } != 0
            || Self::read(self.handle).is_some_and(|display| display.current == target)
    }
}

fn get_ddc() -> Option<u8> {
    displays().into_iter().filter_map(PhysicalMonitors::open).find_map(|monitors| {
        monitors.brightness().next().map(|display| display.percent())
    })
}

fn set_ddc(level: u8) -> bool {
    let mut primary_applied = None;
    for monitors in displays().into_iter().filter_map(PhysicalMonitors::open) {
        for display in monitors.brightness() {
            let applied = display.set(level);
            // The first controllable display is the one the slider reads back.
            primary_applied.get_or_insert(applied);
        }
    }
    primary_applied.unwrap_or(false)
}
