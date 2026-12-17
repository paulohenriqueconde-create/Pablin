use std::path::PathBuf;

pub fn directory() -> PathBuf {
    crate::settings::config_dir().join("skins")
}

#[cfg(windows)]
pub use windows_watch::{start, stop};

#[cfg(windows)]
mod windows_watch {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::sync::Arc;

    use tauri::{AppHandle, Emitter, Manager};
    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows::Win32::Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, INFINITE, SetEvent, WaitForMultipleObjects,
    };
    use windows::core::PCWSTR;

    struct StopEvent(Arc<OwnedHandle>);

    pub fn start(app: &AppHandle) -> io::Result<()> {
        let dir = super::directory();
        std::fs::create_dir_all(&dir)?;
        let path: Vec<_> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
        let event =
            unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.map_err(io::Error::other)?;
        let stop = Arc::new(unsafe { OwnedHandle::from_raw_handle(event.0) });
        let worker_stop = Arc::clone(&stop);
        let worker_app = app.clone();
        std::thread::Builder::new()
            .name("coucou-skin-files".into())
            .spawn(move || {
                let filter = FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_SIZE;
                let change =
                    unsafe { FindFirstChangeNotificationW(PCWSTR(path.as_ptr()), false, filter) };
                let change = match change {
                    Ok(handle) => handle,
                    Err(err) => {
                        crate::log::line(format!("skins: cannot watch folder ({err})"));
                        return;
                    }
                };
                let handles = [HANDLE(worker_stop.as_raw_handle()), change];
                // The thread sleeps until Windows reports a folder change or the app exits.
                while unsafe { WaitForMultipleObjects(&handles, false, INFINITE) }.0
                    == WAIT_OBJECT_0.0 + 1
                {
                    let rearmed = unsafe { FindNextChangeNotification(change) };
                    let _ = worker_app.emit("user-skins-changed", ());
                    if rearmed.is_err() {
                        break;
                    }
                }
                let _ = unsafe { FindCloseChangeNotification(change) };
            })?;
        app.manage(StopEvent(stop));
        Ok(())
    }

    pub fn stop(app: &AppHandle) {
        if let Some(stop) = app.try_state::<StopEvent>() {
            let _ = unsafe { SetEvent(HANDLE(stop.inner().0.as_raw_handle())) };
        }
    }
}
