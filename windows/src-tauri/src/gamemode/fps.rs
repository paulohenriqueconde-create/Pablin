use std::collections::HashMap;
use std::mem::{offset_of, size_of};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows::core::{w, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::Etw::*;
use windows::Win32::System::Memory::{
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, VirtualQuery, FILE_MAP_READ,
    MEMORY_BASIC_INFORMATION, MEMORY_MAPPED_VIEW_ADDRESS,
};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

pub(super) struct Sampler {
    trace: Option<DxgiTrace>,
    attempted: bool,
    rtss: Option<ReadOnlyView>,
    next_rtss: Instant,
    rtss_samples: u8,
}

impl Sampler {
    pub(super) fn new() -> Self {
        Self {
            trace: None,
            attempted: false,
            rtss: None,
            next_rtss: Instant::now(),
            rtss_samples: 0,
        }
    }

    pub(super) fn sample(&mut self) -> Option<(f64, &'static str)> {
        let pid = foreground_pid();
        if let Some(fps) = pid.and_then(|pid| self.rtss_fps(pid)) {
            self.rtss_samples = self.rtss_samples.saturating_add(1);
            if self.rtss_samples >= 2 && self.trace.take().is_some() {
                self.attempted = false;
            }
            return Some((fps, "rtss"));
        }
        self.rtss_samples = 0;
        if pid.is_none() {
            self.rtss = None;
        }
        if pid.is_some() && !self.attempted {
            self.attempted = true;
            self.trace = DxgiTrace::start();
        }
        self.trace
            .as_mut()?
            .sample(pid.unwrap_or_default())
            .map(|fps| (fps, "dxgi"))
    }

    fn rtss_fps(&mut self, pid: u32) -> Option<f64> {
        if self.rtss.is_none() {
            if Instant::now() < self.next_rtss {
                return None;
            }
            self.next_rtss = Instant::now() + Duration::from_secs(5);
            self.rtss = ReadOnlyView::open();
        }
        let fps = self.rtss.as_ref()?.fps(pid);
        if fps.is_none() {
            // A stale view must not keep the named section alive after RTSS exits.
            self.rtss = None;
            self.next_rtss = Instant::now() + Duration::from_secs(5);
        }
        fps
    }
}

fn foreground_pid() -> Option<u32> {
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
    }
    (pid != 0 && pid != unsafe { GetCurrentProcessId() }).then_some(pid)
}

struct ReadOnlyView {
    address: MEMORY_MAPPED_VIEW_ADDRESS,
    len: usize,
}

impl Drop for ReadOnlyView {
    fn drop(&mut self) {
        let _ = unsafe { UnmapViewOfFile(self.address) };
    }
}

impl ReadOnlyView {
    fn open() -> Option<Self> {
        let handle =
            unsafe { OpenFileMappingW(FILE_MAP_READ.0, false, w!("RTSSSharedMemoryV2")) }.ok()?;
        let view = unsafe { MapViewOfFile(handle, FILE_MAP_READ, 0, 0, 0) };
        let _ = unsafe { CloseHandle(handle) };
        if view.Value.is_null() {
            return None;
        }
        let mut view = Self {
            address: view,
            len: 0,
        };
        let mut info = MEMORY_BASIC_INFORMATION::default();
        if unsafe {
            VirtualQuery(
                Some(view.address.Value),
                &mut info,
                size_of::<MEMORY_BASIC_INFORMATION>(),
            )
        } == 0
        {
            return None;
        }

        view.len = info.RegionSize;
        Some(view)
    }

    fn fps(&self, pid: u32) -> Option<f64> {
        // RTSS SDK v2. The application array uses a runtime stride for newer versions.
        const RTSS_SIGNATURE: u32 = 0x52545353;
        const TIME_START: usize = 4 + 260 + 4;
        let ptr = self.address.Value.cast::<u32>();
        let read = |offset: usize| {
            if offset % 4 != 0 || offset.checked_add(4)? > self.len {
                return None;
            }
            // The mapped page is owned by RTSS; no Rust reference is formed to its data.
            Some(unsafe { ptr.add(offset / 4).read_volatile() })
        };
        if read(0)? != RTSS_SIGNATURE || read(4)? >> 16 != 2 {
            return None;
        }
        let stride = read(8)? as usize;
        let base = read(12)? as usize;
        let count = read(16)?.min(1024) as usize;
        if stride < TIME_START + 12
            || base < 20
            || base.checked_add(stride.checked_mul(count)?)? > self.len
        {
            return None;
        }
        for index in 0..count {
            let entry = base + index * stride;
            if read(entry)? != pid {
                continue;
            }
            let end = read(entry + TIME_START + 4)?;
            let start = read(entry + TIME_START)?;
            let frames = read(entry + TIME_START + 8)?;
            let elapsed = end.wrapping_sub(start);
            let age = unsafe { GetTickCount() }.wrapping_sub(end) as i32;
            if start == 0
                || elapsed == 0
                || frames == 0
                || !(-50..=3000).contains(&age)
                || end != read(entry + TIME_START + 4)?
                || read(entry)? != pid
            {
                continue;
            }
            return Some(1000.0 * f64::from(frames) / f64::from(elapsed));
        }
        None
    }
}

// Microsoft-Windows-DXGI, Present::Start (same descriptor used by PresentMon).
const DXGI: GUID = GUID::from_u128(0xca11c036_0102_4a2d_a6ad_f03cfed5d3c9);
const PRESENT: u16 = 42;
const PRESENT_TEST: u32 = 1;

#[repr(C)]
struct Properties {
    header: EVENT_TRACE_PROPERTIES,
    name: [u16; 64],
}

impl Properties {
    fn new() -> Self {
        let mut out = Self {
            header: EVENT_TRACE_PROPERTIES::default(),
            name: [0; 64],
        };
        out.header.Wnode.BufferSize = size_of::<Self>() as u32;
        out.header.Wnode.ClientContext = 1;
        out.header.Wnode.Flags = WNODE_FLAG_TRACED_GUID;
        out.header.LoggerNameOffset = offset_of!(Self, name) as u32;
        out.header.LogFileMode = EVENT_TRACE_REAL_TIME_MODE;
        out.header.BufferSize = 16;
        out.header.MinimumBuffers = 2;
        out.header.MaximumBuffers = 8;
        out.header.FlushTimer = 1;
        out
    }
}

#[derive(Default)]
struct SampleWindow {
    pid: u32,
    chains: HashMap<u64, u32>,
}

#[derive(Default)]
struct Events {
    foreground: AtomicU32,
    sample: Mutex<SampleWindow>,
}

struct DxgiTrace {
    control: CONTROLTRACE_HANDLE,
    consumer: Option<PROCESSTRACE_HANDLE>,
    thread: Option<JoinHandle<()>>,
    events: Arc<Events>,
    last_sample: Instant,
}

impl DxgiTrace {
    fn start() -> Option<Self> {
        let mut name: Vec<u16> = format!("CoucouGame-{}", unsafe { GetCurrentProcessId() })
            .encode_utf16()
            .chain([0])
            .collect();
        let mut properties = Properties::new();
        let mut control = CONTROLTRACE_HANDLE::default();
        unsafe { StartTraceW(&mut control, PCWSTR(name.as_ptr()), &mut properties.header) }
            .ok()
            .ok()?;
        let mut this = Self {
            control,
            consumer: None,
            thread: None,
            events: Arc::new(Events::default()),
            last_sample: Instant::now(),
        };
        // Filter at the provider so unrelated DXGI events never reach the consumer.
        let events = EVENT_FILTER_EVENT_ID {
            FilterIn: true,
            Reserved: 0,
            Count: 1,
            Events: [PRESENT],
        };
        let mut filter = EVENT_FILTER_DESCRIPTOR {
            Ptr: std::ptr::from_ref(&events) as usize as u64,
            Size: size_of::<EVENT_FILTER_EVENT_ID>() as u32,
            Type: EVENT_FILTER_TYPE_EVENT_ID,
        };
        let parameters = ENABLE_TRACE_PARAMETERS {
            Version: ENABLE_TRACE_PARAMETERS_VERSION_2,
            EnableFilterDesc: &mut filter,
            FilterDescCount: 1,
            ..Default::default()
        };
        unsafe {
            EnableTraceEx2(
                control,
                &DXGI,
                EVENT_CONTROL_CODE_ENABLE_PROVIDER.0,
                0,
                2,
                0,
                0,
                Some(&parameters),
            )
        }
        .ok()
        .ok()?;
        let mut log = EVENT_TRACE_LOGFILEW {
            LoggerName: PWSTR(name.as_mut_ptr()),
            Context: Arc::as_ptr(&this.events).cast_mut().cast(),
            ..Default::default()
        };
        log.Anonymous1.ProcessTraceMode =
            PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD;
        log.Anonymous2.EventRecordCallback = Some(present_event);
        let consumer = unsafe { OpenTraceW(&mut log) };
        if consumer.Value == u64::MAX {
            return None;
        }
        this.consumer = Some(consumer);
        this.thread = Some(
            thread::Builder::new()
                .name("coucou-dxgi-events".into())
                .spawn(move || unsafe {
                    let _ = ProcessTrace(&[consumer], None, None);
                })
                .ok()?,
        );
        Some(this)
    }

    fn sample(&mut self, pid: u32) -> Option<f64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_sample).as_secs_f64();
        self.last_sample = now;
        let mut window = self.events.sample.lock().ok()?;
        let frames = (window.pid == pid && pid != 0)
            .then(|| window.chains.values().copied().max())
            .flatten();
        window.chains.clear();
        window.pid = pid;
        self.events.foreground.store(pid, Ordering::Relaxed);
        frames
            .filter(|&frames| frames > 0 && elapsed > 0.0)
            .map(|frames| f64::from(frames) / elapsed)
    }
}

impl Drop for DxgiTrace {
    fn drop(&mut self) {
        unsafe {
            if let Some(consumer) = self.consumer.take() {
                let _ = CloseTrace(consumer);
            }
            let mut properties = Properties::new();
            let _ = ControlTraceW(
                self.control,
                PCWSTR::null(),
                &mut properties.header,
                EVENT_TRACE_CONTROL_STOP,
            );
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

unsafe extern "system" fn present_event(raw: *mut EVENT_RECORD) {
    let Some(event) = (unsafe { raw.as_ref() }) else {
        return;
    };
    let header = &event.EventHeader;
    if header.ProviderId != DXGI || header.EventDescriptor.Id != PRESENT || event.UserData.is_null()
    {
        return;
    }
    let Some(events) = (unsafe { event.UserContext.cast::<Events>().as_ref() }) else {
        return;
    };
    let pid = header.ProcessId;
    if pid == 0 || pid != events.foreground.load(Ordering::Relaxed) {
        return;
    }
    let bits32 = u32::from(header.Flags) & EVENT_HEADER_FLAG_32_BIT_HEADER != 0;
    let pointer_len = if bits32 { 4 } else { 8 };
    if usize::from(event.UserDataLength) < pointer_len + 4 {
        return;
    }
    let mut chain = [0; 8];
    let data = unsafe { std::slice::from_raw_parts(event.UserData.cast::<u8>(), pointer_len + 4) };
    chain[..pointer_len].copy_from_slice(&data[..pointer_len]);
    let flags = u32::from_le_bytes(data[pointer_len..].try_into().unwrap_or_default());
    if flags & PRESENT_TEST != 0 {
        return;
    }
    let Ok(mut window) = events.sample.lock() else {
        return;
    };
    if window.pid != pid {
        return;
    }
    let chain = u64::from_le_bytes(chain);
    if window.chains.len() < 16 || window.chains.contains_key(&chain) {
        let count = window.chains.entry(chain).or_default();
        *count = count.saturating_add(1);
    }
}
