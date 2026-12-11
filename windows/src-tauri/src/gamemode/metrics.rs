use std::collections::HashMap;
use std::mem::size_of;
use std::time::Instant;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
    PdhOpenQueryW, PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE_ITEM_W,
    PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::GetSystemTimes;

use super::{fps, temperature, Metrics};

pub(super) struct Sampler {
    cpu: Option<(u64, u64)>,
    gpu: Option<GpuQuery>,
    frames: fps::Sampler,
    temperature: temperature::Sampler,
    last_temperatures: (Option<f64>, Option<f64>),
    last_temperature_sample: Option<Instant>,
}

impl Sampler {
    pub(super) fn new() -> Self {
        Self {
            cpu: cpu_times(),
            gpu: GpuQuery::open(),
            frames: fps::Sampler::new(),
            temperature: temperature::Sampler::new(),
            last_temperatures: (None, None),
            last_temperature_sample: None,
        }
    }

    pub(super) fn sample(&mut self) -> Metrics {
        let next = cpu_times();
        let cpu_percent = self
            .cpu
            .zip(next)
            .and_then(|((idle, total), (new_idle, new_total))| {
                let elapsed = new_total.checked_sub(total)?;
                let spent_idle = new_idle.checked_sub(idle)?;
                (elapsed > 0)
                    .then(|| 100.0 * (1.0 - spent_idle.min(elapsed) as f64 / elapsed as f64))
            });
        self.cpu = next;
        let (ram_gb, ram_percent) = memory();
        let gpu_percent = self.gpu.as_mut().and_then(GpuQuery::sample);
        let (fps, fps_source) = self.frames.sample().unzip();
        // Most sensors refresh more slowly than CPU counters. Keep WMI traffic low.
        if self
            .last_temperature_sample
            .is_none_or(|last| last.elapsed().as_secs() >= 3)
        {
            self.last_temperatures = self.temperature.sample();
            self.last_temperature_sample = Some(Instant::now());
        }
        Metrics {
            fps,
            fps_source,
            gpu_percent,
            gpu_celsius: self.last_temperatures.1,
            cpu_percent,
            cpu_celsius: self.last_temperatures.0,
            ram_gb,
            ram_percent,
        }
    }
}

fn cpu_times() -> Option<(u64, u64)> {
    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
    let time = |ft: FILETIME| (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime);
    // Kernel includes idle time.
    Some((time(idle), time(kernel) + time(user)))
}

fn memory() -> (Option<f64>, Option<f64>) {
    let mut state = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut state) }.is_err() || state.ullTotalPhys == 0 {
        return (None, None);
    }
    let used = state.ullTotalPhys.saturating_sub(state.ullAvailPhys);
    (
        Some(used as f64 / (1_u64 << 30) as f64),
        Some(100.0 * used as f64 / state.ullTotalPhys as f64),
    )
}

struct GpuQuery {
    query: PDH_HQUERY,
    counter: PDH_HCOUNTER,
    buffer: Vec<PDH_FMT_COUNTERVALUE_ITEM_W>,
    engines: HashMap<[u16; 96], f64>,
}

impl GpuQuery {
    fn open() -> Option<Self> {
        let mut this = Self {
            query: PDH_HQUERY::default(),
            counter: PDH_HCOUNTER::default(),
            buffer: Vec::new(),
            engines: HashMap::new(),
        };
        unsafe {
            if PdhOpenQueryW(PCWSTR::null(), 0, &mut this.query) != 0
                || PdhAddEnglishCounterW(
                    this.query,
                    w!(r"\GPU Engine(*engtype_3D)\Utilization Percentage"),
                    0,
                    &mut this.counter,
                ) != 0
            {
                return None;
            }
            PdhCollectQueryData(this.query);
        }
        Some(this)
    }

    fn sample(&mut self) -> Option<f64> {
        let item_size = size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
        let mut bytes = (self.buffer.len() * item_size) as u32;
        let mut len = 0;
        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return None;
            }
            let result = PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut len,
                (!self.buffer.is_empty()).then(|| self.buffer.as_mut_ptr()),
            );
            if result == PDH_MORE_DATA && bytes <= 1024 * 1024 {
                self.buffer.resize(
                    (bytes as usize).div_ceil(item_size),
                    PDH_FMT_COUNTERVALUE_ITEM_W::default(),
                );
                bytes = (self.buffer.len() * item_size) as u32;
                if PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut bytes,
                    &mut len,
                    Some(self.buffer.as_mut_ptr()),
                ) != 0
                {
                    return None;
                }
            } else if result != 0 {
                return None;
            }
            self.engines.clear();
            for item in self.buffer.get(..len as usize)? {
                if item.szName.is_null()
                    || !matches!(
                        item.FmtValue.CStatus,
                        PDH_CSTATUS_NEW_DATA | PDH_CSTATUS_VALID_DATA
                    )
                {
                    continue;
                }
                let usage = item.FmtValue.Anonymous.doubleValue;
                if !usage.is_finite() || usage < 0.0 {
                    continue;
                }
                let instance = PCWSTR(item.szName.0);
                let name = instance.as_wide();
                // Instances contain a process prefix followed by adapter and engine identifiers.
                // Sum all processes per physical engine, then take the busiest 3D engine.
                if let Some(engine) = name.splitn(3, |&ch| ch == b'_' as u16).nth(2) {
                    // The suffix contains the adapter LUID, physical index, engine number and type.
                    // Store it inline so consecutive ticks reuse the map without allocating keys.
                    let mut key = [0; 96];
                    if let Some(prefix) = key.get_mut(..engine.len()) {
                        prefix.copy_from_slice(engine);
                        *self.engines.entry(key).or_default() += usage;
                    }
                }
            }
        }
        self.engines
            .values()
            .copied()
            .reduce(f64::max)
            .map(|used| used.min(100.0))
    }
}

impl Drop for GpuQuery {
    fn drop(&mut self) {
        if !self.query.is_invalid() {
            unsafe {
                let _ = PdhCloseQuery(self.query);
            }
        }
    }
}
