// Windows: Win32 for the island window and the cursor, %APPDATA% for files.

use std::collections::HashMap;
use std::os::windows::io::RawHandle;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use tauri::{AppHandle, Manager, WebviewWindow};

use ::windows::core::{w, BOOL, HSTRING, PCWSTR, PWSTR};
use ::windows::Win32::Foundation::{
    CloseHandle, HANDLE, HLOCAL, HWND, LPARAM, LocalFree, POINT, RECT, RPC_E_CHANGED_MODE,
};
use ::windows::Win32::Graphics::Gdi::{CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, HRGN};
use ::windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
};
use ::windows::Win32::Security::{
    GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use ::windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use ::windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use ::windows::Win32::System::Ole::RevokeDragDrop;
use ::windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
use ::windows::Win32::System::Registry::{RegGetValueW, HKEY_CLASSES_ROOT, RRF_RT_REG_SZ};
use ::windows::Win32::System::SystemInformation::GetLocalTime;
use ::windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use ::windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyboardLayoutList, MapVirtualKeyExW, ToUnicodeEx, HKL, MAPVK_VK_TO_VSC,
    VK_CONTROL, VK_LBUTTON, VK_MENU, VK_SHIFT,
};
use ::windows::Win32::UI::Shell::{
    ShellExecuteExW, SHELLEXECUTEINFOW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumChildWindows, EnumWindows, GetClassNameW, GetCursorPos,
    GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW, ShowWindow,
    GWL_EXSTYLE, GW_OWNER, SW_RESTORE, SW_SHOW, SW_SHOWNORMAL, WS_EX_APPWINDOW, WS_EX_NOACTIVATE,
    WS_EX_LAYERED, WS_EX_TRANSPARENT,
    WS_EX_TOOLWINDOW, IsChild, WindowFromPoint,
};

use super::LocalTime;
use crate::session_window::{self, Proc};

/// File name of the Claude Code relay.
pub const HOOK_EXE: &str = "coucou-hook.exe";

/// Environment variable holding the home directory.
pub const HOME_VAR: &str = "USERPROFILE";

/// Keeps spawned helpers from flashing a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ── Files ─────────────────────────────────────────────────────────────────────

/// %APPDATA%\Coucou — preferences.
pub fn config_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Coucou")
}

/// %LOCALAPPDATA%\Coucou — where coucou-hook.exe, the inbox and the log live.
pub fn local_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Coucou")
}

/// Where a saved image goes, best first: Pictures (also where OneDrive moves
/// it), then Downloads and the profile folder. The caller takes the first one
/// that exists. Read from the environment rather than the Known Folders API: a
/// relocated Pictures folder falls back to Downloads, which is fine for a PNG.
pub fn picture_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    if let Some(home) = &home {
        dirs.push(home.join("Pictures"));
    }
    if let Some(onedrive) = std::env::var_os("OneDrive").map(PathBuf::from) {
        dirs.push(onedrive.join("Pictures"));
    }
    if let Some(home) = home {
        dirs.push(home.join("Downloads"));
        dirs.push(home);
    }
    dirs
}

/// Creates `dir` and restricts its DACL (no inheritance) to LocalSystem,
/// Administrators, and the current user SID so shared directories cannot be swapped.
pub fn ensure_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let Some(sid) = current_user_sid() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "cannot resolve current user SID",
        ));
    };
    let sddl = HSTRING::from(format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{sid})"));
    let path_wide = HSTRING::from(dir.as_os_str());
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string()))?;

        let mut present = BOOL(0);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut defaulted = BOOL(0);
        let res = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
        let win_err = if res.is_ok() && present.as_bool() && !dacl.is_null() {
            SetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(dacl),
                None,
            )
        } else {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "security descriptor has no DACL",
            ));
        };
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        if win_err.0 != 0 {
            return Err(std::io::Error::from_raw_os_error(win_err.0 as i32));
        }
    }
    Ok(())
}

/// Nothing to set up before the webview starts.
pub fn prepare_environment() {}

pub fn local_time() -> LocalTime {
    let t = unsafe { GetLocalTime() };
    LocalTime {
        year: t.wYear.into(),
        month: t.wMonth.into(),
        day: t.wDay.into(),
        hour: t.wHour.into(),
        minute: t.wMinute.into(),
        second: t.wSecond.into(),
    }
}

// ── Processes ─────────────────────────────────────────────────────────────────

/// Spawned helpers must never flash a console window.
pub fn no_console(cmd: &mut Command) -> &mut Command {
    cmd.creation_flags(CREATE_NO_WINDOW)
}

pub fn open_url(url: &str) {
    let _ = no_console(Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", url]))
        .spawn();
}

/// Whether an app on this computer registered the URL scheme (`whatsapp`…), so
/// `open_url` on one of its links reaches that app instead of a "pick an app"
/// prompt. Every registered scheme carries an empty "URL Protocol" value; a
/// Microsoft Store app's is written there too, for as long as it is installed.
pub fn handles_scheme(scheme: &str) -> bool {
    let key = HSTRING::from(scheme);
    unsafe {
        RegGetValueW(HKEY_CLASSES_ROOT, PCWSTR(key.as_ptr()), w!("URL Protocol"), RRF_RT_REG_SZ, None, None, None)
    }
    .is_ok()
}

pub fn reveal_folder(path: &str) {
    let _ = Command::new("explorer").arg(path).spawn();
}

/// Our own `where`: walks %PATH% against %PATHEXT%, no shell involved.
/// Rust quotes arguments correctly for `.cmd`/`.bat` targets since 1.77, so
/// spawning `code.cmd` directly is safe.
pub fn find_on_path(stem: &str) -> Option<PathBuf> {
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let dirs = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&dirs) {
        for ext in exts.split(';').filter(|e| !e.is_empty()) {
            let candidate = dir.join(format!("{stem}{}", ext.to_lowercase()));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Where a CLI such as `codex` or `claude` may be, best first: %PATH% (the
/// .exe or npm's .cmd), then npm's global folder, the Volta / Bun / pnpm ones
/// and the native installers' %USERPROFILE%\.local\bin. Rust quotes arguments
/// safely for a `.cmd` (see find_on_path).
pub fn cli_candidates(name: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = find_on_path(name).into_iter().collect();
    let var = |k: &str| std::env::var_os(k).map(PathBuf::from).filter(|p| p.is_absolute());
    if let Some(appdata) = var("APPDATA") {
        out.push(appdata.join("npm").join(format!("{name}.cmd")));
    }
    if let Some(local) = var("LOCALAPPDATA") {
        out.push(local.join("Volta").join("bin").join(format!("{name}.exe")));
        out.push(local.join("pnpm").join(format!("{name}.cmd")));
    }
    if let Some(home) = var("USERPROFILE") {
        out.push(home.join(".bun").join("bin").join(format!("{name}.exe")));
        out.push(home.join(".local").join("bin").join(format!("{name}.exe")));
    }
    out.retain(|p| p.is_file());
    out
}

// ── Who we are ────────────────────────────────────────────────────────────────
//
// Named pipes share one machine-wide namespace, so the SID in the name is what
// keeps two accounts on the same machine from ever meeting on `coucou-*`.
// coucou-hook computes the same string (hook/src/win.rs) and additionally checks
// that the process serving the pipe really is us.

/// The SID of the account this process runs as, as `S-1-5-21-…`.
pub fn current_user_sid() -> Option<String> {
    unsafe { process_user_sid(GetCurrentProcess()) }
}

unsafe fn process_user_sid(process: HANDLE) -> Option<String> {
    let mut token = HANDLE::default();
    OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;

    // First call sizes the buffer, second fills it.
    let mut needed = 0u32;
    let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
    if needed == 0 {
        let _ = CloseHandle(token);
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = GetTokenInformation(
        token,
        TokenUser,
        Some(buf.as_mut_ptr().cast()),
        needed,
        &mut needed,
    )
    .is_ok();
    let _ = CloseHandle(token);
    if !ok {
        return None;
    }

    let user = &*(buf.as_ptr() as *const TOKEN_USER);
    let mut text = PWSTR::null();
    ConvertSidToStringSidW(user.User.Sid, &mut text).ok()?;
    let sid = text.to_string().ok();
    let _ = LocalFree(Some(HLOCAL(text.0 as *mut _)));
    sid
}

// The display name only feeds Mochi's greeting (identity.rs). The calls are
// declared here by hand, with their documented C signatures, so they need no
// extra `windows` crate features.
#[link(name = "secur32")]
extern "system" {
    fn GetUserNameExW(name_format: i32, name_buffer: *mut u16, size: *mut u32) -> u8;
}

#[link(name = "netapi32")]
extern "system" {
    fn NetUserGetInfo(server: *const u16, user: *const u16, level: u32, buffer: *mut *mut u8) -> u32;
    fn NetApiBufferFree(buffer: *mut core::ffi::c_void) -> u32;
}

/// EXTENDED_NAME_FORMAT::NameDisplay.
const NAME_DISPLAY: i32 = 3;

/// The account's display name ("Louis Raille"): the directory's for a domain
/// or Entra account, else the local account's "Full name", else nothing.
pub fn user_full_name() -> Option<String> {
    directory_display_name().or_else(local_full_name).filter(|n| !n.trim().is_empty())
}

fn directory_display_name() -> Option<String> {
    let mut buf = [0u16; 256];
    let mut size = buf.len() as u32;
    // On success `size` is the length copied, without the terminating null.
    let ok = unsafe { GetUserNameExW(NAME_DISPLAY, buf.as_mut_ptr(), &mut size) } != 0;
    if !ok || size as usize > buf.len() {
        return None;
    }
    String::from_utf16(&buf[..size as usize]).ok()
}

fn local_full_name() -> Option<String> {
    let user = std::env::var("USERNAME").ok().filter(|u| !u.is_empty())?;
    let wide: Vec<u16> = user.encode_utf16().chain(std::iter::once(0)).collect();
    let mut info: *mut u8 = std::ptr::null_mut();
    // Level 10 is USER_INFO_10 { name, comment, usr_comment, full_name }, four
    // wide-string pointers; any user may read it about themselves.
    let status = unsafe { NetUserGetInfo(std::ptr::null(), wide.as_ptr(), 10, &mut info) };
    if status != 0 || info.is_null() {
        return None;
    }
    unsafe {
        let full = *(info as *const *const u16).add(3);
        let text = if full.is_null() {
            None
        } else {
            let mut len = 0usize;
            while len < 256 && *full.add(len) != 0 {
                len += 1;
            }
            String::from_utf16(std::slice::from_raw_parts(full, len)).ok()
        };
        NetApiBufferFree(info.cast());
        text
    }
}

// ── Cursor ────────────────────────────────────────────────────────────────────

/// The 60 Hz poll reads the cursor and flips click-through from it.
pub const CURSOR_POLL: bool = true;

/// Cursor position in physical screen pixels.
pub fn cursor_physical() -> Option<(f64, f64)> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x as f64, p.y as f64))
}

/// True while the left mouse button is held — the only signal we get that a
/// drag might be in flight before it reaches the window.
pub fn left_button_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

// ── Island window ─────────────────────────────────────────────────────────────

fn hwnd_of(win: &WebviewWindow) -> Option<HWND> {
    let raw = win.hwnd().ok()?.0 as isize;
    if raw == 0 {
        return None;
    }
    Some(HWND(raw as *mut _))
}

/// Keeps the settings window from showing the "no drop" cursor.
///
/// wry installs its drop target by walking the webview's child windows **once**,
/// when the webview is created. WebView2 creates `Chrome_RenderWidgetHostHWND`
/// later and registers its own target on it; being the innermost window, that one
/// wins, and since the page has no HTML5 drop handler it refuses everything.
/// Revoking it makes OLE fall through to wry's target. The island is the other
/// way round: it takes drops through WebView2's own target (see webview_drop.rs),
/// so its windows are left alone.
///
/// Cheap and idempotent, so it is simply re-run whenever a drag might be starting.
pub fn unblock_webview_drops(app: &AppHandle) {
    let Some(win) = app.get_webview_window("settings") else { return };
    let Some(hwnd) = hwnd_of(&win) else { return };
    unsafe {
        let _ = EnumChildWindows(Some(hwnd), Some(revoke_render_widget), LPARAM(0));
    }
}

unsafe extern "system" fn revoke_render_widget(hwnd: HWND, _: LPARAM) -> BOOL {
    let mut name = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut name) };
    if len > 0 {
        let class = String::from_utf16_lossy(&name[..len as usize]);
        if class == "Chrome_RenderWidgetHostHWND" {
            let _ = unsafe { RevokeDragDrop(hwnd) };
        }
    }
    true.into()
}

/// WS_EX_NOACTIVATE keeps clicks from stealing focus; WS_EX_TOOLWINDOW keeps the
/// island out of Alt-Tab.
pub fn make_non_activating(win: &WebviewWindow) {
    let Some(hwnd) = hwnd_of(win) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = overlay_bits(ex | WS_EX_NOACTIVATE.0 as isize);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
    }
}

/// A keyboard shortcut opened the island: activating it is enough here.
pub fn grab_keyboard(win: &WebviewWindow) {
    set_activating(win, true);
}

/// Temporarily allow activation so a text field inside the island can be typed in.
pub fn set_activating(win: &WebviewWindow, activating: bool) {
    let Some(hwnd) = hwnd_of(win) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = overlay_bits(if activating {
            ex & !(WS_EX_NOACTIVATE.0 as isize)
        } else {
            ex | WS_EX_NOACTIVATE.0 as isize
        });
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
    }
}

/// An overlay, not an app: a tool window without WS_EX_APPWINDOW, so no taskbar
/// (Windows' own, or a replacement like Bloom) and no Alt+Tab lists it.
fn overlay_bits(ex: isize) -> isize {
    (ex | WS_EX_TOOLWINDOW.0 as isize) & !(WS_EX_APPWINDOW.0 as isize)
}

/// Click-through on or off. The windowing layer rebuilds the extended style
/// from its own flags when it does this, dropping the overlay bits, so they are
/// put back right after, queued on the UI thread behind that change (the cursor
/// polls call this from their own threads).
pub fn set_click_through(win: &WebviewWindow, ignore: bool) {
    let w = win.clone();
    let _ = win.run_on_main_thread(move || {
        let (current, _) = island_input(&w).unwrap_or((ignore, false));
        let _ = w.set_ignore_cursor_events(current);
        let restore = w.clone();
        let _ = w.run_on_main_thread(move || {
            let Some(hwnd) = hwnd_of(&restore) else { return };
            unsafe {
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let mut want = overlay_bits(ex);
                if let Some((ignore, activating)) = island_input(&restore) {
                    if activating {
                        want &= !(WS_EX_NOACTIVATE.0 as isize);
                    } else {
                        want |= WS_EX_NOACTIVATE.0 as isize;
                    }
                    if ignore {
                        want |= (WS_EX_LAYERED | WS_EX_TRANSPARENT).0 as isize;
                    } else {
                        want &= !(WS_EX_TRANSPARENT.0 as isize);
                    }
                }
                if want != ex {
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
                }
            }
        });
    });
}

fn island_input(win: &WebviewWindow) -> Option<(bool, bool)> {
    if win.label() != crate::island::WINDOW_LABEL {
        return None;
    }
    win.app_handle()
        .try_state::<crate::Shared>()
        .map(|state| state.gate.window_input())
}

/// The expanded Windows panel uses the cursor poll instead of GTK's input shape.
pub fn set_input_region(_win: &WebviewWindow, _rect: Option<(f64, f64, f64, f64)>) {}

/// Clip the native window to the pill so hit-testing also works across
/// processes, even if the physical window is larger than the pill on this display.
#[derive(Clone, Copy, PartialEq, Eq)]
struct RegionShape {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
    radius: i32,
    side: bool,
    round_all: bool,
}

#[derive(Default)]
pub struct PillRegionCache(std::sync::Mutex<Option<(usize, Option<RegionShape>)>>);

pub fn set_island_pill_region(
    win: &WebviewWindow,
    pill: Option<(f64, f64, f64)>,
    side: bool,
    round_all: bool,
    cache: &PillRegionCache,
) {
    let Some(hwnd) = hwnd_of(win) else { return };
    let shape = if let Some((w, h, radius)) = pill {
        let Ok(size) = win.inner_size() else { return };
        let scale = win.scale_factor().unwrap_or(1.0);
        let width = (w.max(0.0) * scale).round() as i32;
        let height = (h.max(0.0) * scale).round() as i32;
        let max_radius = if round_all { width.min(height) / 2 } else if side { width.min(height / 2) } else { height.min(width / 2) };
        let radius = ((radius * scale).round() as i32).clamp(0, max_radius);
        let left = if side { 0 } else { (size.width as i32 - width) / 2 };
        let top = if side { (size.height as i32 - height) / 2 } else { 0 };
        Some(if width == 0 || height == 0 {
            RegionShape { left: 0, top: 0, width: 0, height: 0, radius: 0, side, round_all }
        } else {
            RegionShape { left, top, width, height, radius, side, round_all }
        })
    } else {
        None
    };
    let key = (hwnd.0 as usize, shape);
    if *cache.0.lock().unwrap() == Some(key) {
        return;
    }
    let region = match shape {
        Some(RegionShape { left, top, width, height, radius: 0, .. }) => unsafe {
            CreateRectRgn(left, top, left + width, top + height)
        },
        Some(RegionShape { left, top, width, height, radius, side, round_all }) => unsafe {
            // Extend the shape beyond its attached edge to square those corners.
            let x = if side && !round_all { left - radius } else { left };
            let y = if !side && !round_all { top - radius } else { top };
            // Leave one physical pixel for the webview's antialiased contour.
            CreateRoundRectRgn(x - 1, y - 1, left + width + 1, top + height + 1, 2 * radius + 2, 2 * radius + 2)
        },
        None => HRGN::default(),
    };
    if pill.is_some() && region.is_invalid() {
        return;
    }
    // On success Windows takes ownership. On failure the caller must free it.
    unsafe {
        if SetWindowRgn(hwnd, (!region.is_invalid()).then_some(region), true) != 0 {
            *cache.0.lock().unwrap() = Some(key);
        } else if !region.is_invalid() {
            let _ = DeleteObject(region.into());
        }
    }
}

pub fn island_under_pointer(win: &WebviewWindow, cx: f64, cy: f64) -> bool {
    let Some(hwnd) = hwnd_of(win) else { return false };
    let point = POINT { x: cx as i32, y: cy as i32 };
    let mut bounds = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut bounds) }.is_ok()
        && (point.x < bounds.left || point.x >= bounds.right || point.y < bounds.top || point.y >= bounds.bottom)
    {
        return false;
    }
    let hit = unsafe { WindowFromPoint(point) };
    hit == hwnd || unsafe { IsChild(hwnd, hit).as_bool() }
}

/// The cursor poll already parks itself with the island (island.rs): nothing to do.
pub fn set_pointer_watch(_active: bool) {}

/// `set_position` already places a Win32 window on the right display.
pub fn pin_to_monitor(_win: &WebviewWindow, _x: i32, _y: i32) {}

// ── Session windows ("Open terminal") ─────────────────────────────────────────
//
// See session_window.rs: the relay's ancestors lead to the terminal or editor
// window a Claude Code session runs in.

/// The process on the other end of a relay connection.
pub fn pipe_client_pid(handle: RawHandle) -> Option<u32> {
    let mut pid = 0u32;
    unsafe { GetNamedPipeClientProcessId(HANDLE(handle), &mut pid).ok()? };
    (pid != 0).then_some(pid)
}

/// True when the named pipe client belongs to the same user SID as this process.
pub fn pipe_client_is_same_user(handle: RawHandle) -> bool {
    let Some(mine) = current_user_sid() else { return false };
    let Some(pid) = pipe_client_pid(handle) else { return false };
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let theirs = process_user_sid(process);
        let _ = CloseHandle(process);
        theirs.as_deref() == Some(mine.as_str())
    }
}

/// Creates a named pipe instance with an explicit owner-restricted DACL
/// (`SYSTEM`, `Administrators`, and the current user SID — no `Everyone`).
pub fn create_private_pipe(
    name: &str,
    first_instance: bool,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    let Some(sid) = current_user_sid() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "cannot resolve current user SID",
        ));
    };
    let sddl = HSTRING::from(format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{sid})"));
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string()))?;
    }
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: BOOL(0),
    };
    let mut opts = tokio::net::windows::named_pipe::ServerOptions::new();
    opts.first_pipe_instance(first_instance);
    let res = unsafe { opts.create_with_security_attributes_raw(name, (&raw mut sa).cast()) };
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
    res
}

/// Whether a program runs (by its executable's name, any case): the Mail pill asks for
/// OUTLOOK.EXE before it starts PowerShell, so a closed Outlook costs nothing.
pub fn process_running(exe: &str) -> bool {
    any_process_running(&[exe])
}

/// One snapshot for all editions of an app. Stop at the first match.
pub fn any_process_running(executables: &[&str]) -> bool {
    visit_processes(|entry| {
        let image = process_image(entry);
        executables.iter().any(|exe| wide_eq_ignore_ascii_case(image, exe))
    })
}

pub(crate) fn process_has_image(pid: u32, executables: &[&str]) -> bool {
    use ::windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let mut path = [0u16; 1024];
        let mut len = path.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut len);
        let _ = CloseHandle(process);
        result.is_ok() && path[..len as usize].rsplit(|c| *c == u16::from(b'\\') || *c == u16::from(b'/')).next()
            .is_some_and(|name| executables.iter().any(|exe| wide_eq_ignore_ascii_case(name, exe)))
    }
}

use ::windows::Win32::Media::Audio::{IAudioSessionControl2, IMMDeviceEnumerator, ISimpleAudioVolume};

pub struct AppAudioSession {
    owner: IAudioSessionControl2,
    pub volume: ISimpleAudioVolume,
}

impl AppAudioSession {
    pub fn instance_id(&self) -> Option<String> {
        use ::windows::Win32::System::Com::CoTaskMemFree;
        unsafe {
            let ptr = self.owner.GetSessionInstanceIdentifier().ok()?;
            if ptr.is_null() {
                return None;
            }
            let value = ptr.to_string().ok();
            CoTaskMemFree(Some(ptr.0.cast()));
            value
        }
    }
}

/// Render sessions for the supplied executables, including per-app output routing. Caller owns COM.
pub fn app_audio_sessions(devices: &IMMDeviceEnumerator, executables: &[&str], active_only: bool) -> ::windows::core::Result<Vec<AppAudioSession>> {
    use ::windows::core::Interface;
    use ::windows::Win32::Media::Audio::{eRender, AudioSessionStateActive, AudioSessionStateExpired, IAudioSessionManager2, DEVICE_STATE_ACTIVE};
    use ::windows::Win32::System::Com::CLSCTX_ALL;
    let mut out = Vec::new();
    let mut scan_error = None;
    unsafe {
        let endpoints = devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        for i in 0..endpoints.GetCount()? {
            let scan = endpoints.Item(i)
                .and_then(|device| device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None))
                .and_then(|manager| manager.GetSessionEnumerator())
                .and_then(|sessions| Ok((sessions.GetCount()?, sessions)));
            let (count, sessions) = match scan {
                Ok(scan) => scan,
                Err(error) => {
                    scan_error = Some(error);
                    continue;
                }
            };
            for j in 0..count {
                let Ok(control) = sessions.GetSession(j) else { continue };
                let Ok(state) = control.GetState() else { continue };
                if state == AudioSessionStateExpired || (active_only && state != AudioSessionStateActive) {
                    continue;
                }
                let Ok(owner) = control.cast::<IAudioSessionControl2>() else { continue };
                let pid = owner.GetProcessId().unwrap_or(0);
                if pid != 0 && process_has_image(pid, executables) {
                    match control.cast::<ISimpleAudioVolume>() {
                        Ok(volume) => out.push(AppAudioSession { owner, volume }),
                        Err(error) => scan_error = Some(error),
                    }
                }
            }
        }
    }
    if let (true, Some(error)) = (out.is_empty(), scan_error) {
        return Err(error);
    }
    Ok(out)
}

/// Send a single validated key chord. Leave the user's own keyboard state alone.
pub fn send_shortcut(key: u16, ctrl: bool, shift: bool, alt: bool) -> bool {
    use ::windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY,
        VK_LWIN, VK_RWIN,
    };
    let key = VIRTUAL_KEY(key);
    if [VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN, key]
        .iter().any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) < 0 })
    {
        return false;
    }
    let modifiers = [(VK_CONTROL, ctrl), (VK_SHIFT, shift), (VK_MENU, alt)];
    let keys: Vec<_> = modifiers.into_iter().filter_map(|(vk, on)| on.then_some(vk))
        .chain(std::iter::once(key)).collect();
    let event = |vk, up| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() }, ..Default::default() } },
    };
    let events: Vec<_> = keys.iter().map(|&vk| event(vk, false))
        .chain(keys.iter().rev().map(|&vk| event(vk, true))).collect();
    let size = std::mem::size_of::<INPUT>() as i32;
    let sent = unsafe { SendInput(&events, size) } as usize;
    if sent == events.len() {
        return true;
    }
    let held = sent.min(keys.len()).saturating_sub(sent.saturating_sub(keys.len()));
    if held > 0 {
        let releases: Vec<_> = keys[..held].iter().rev().map(|&vk| event(vk, true)).collect();
        unsafe { SendInput(&releases, size) };
    }
    false
}

pub fn wide_eq_ignore_ascii_case(value: &[u16], expected: &str) -> bool {
    fn lower(c: u16) -> u16 {
        if (u16::from(b'A')..=u16::from(b'Z')).contains(&c) {
            c + u16::from(b'a' - b'A')
        } else {
            c
        }
    }
    value.iter().copied().map(lower).eq(expected.encode_utf16().map(lower))
}

fn process_image(entry: &PROCESSENTRY32W) -> &[u16] {
    let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
    &entry.szExeFile[..len]
}

/// Return true when the visitor requests an early stop.
fn visit_processes(mut visit: impl FnMut(&PROCESSENTRY32W) -> bool) -> bool {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};

    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return false;
    };
    let _handle = unsafe { OwnedHandle::from_raw_handle(snapshot.0) };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
    while more {
        if visit(&entry) {
            return true;
        }
        more = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
    }
    false
}

/// Every process, by ID: its parent and its executable's name.
fn process_table() -> HashMap<u32, Proc> {
    let mut out = HashMap::new();
    visit_processes(|entry| {
        out.insert(
            entry.th32ProcessID,
            Proc {
                parent: entry.th32ParentProcessID,
                exe: String::from_utf16_lossy(process_image(entry)),
            },
        );
        false
    });
    out
}

/// The ancestors of a process, nearest first, below the desktop shell.
pub fn process_ancestors(pid: u32) -> Vec<u32> {
    session_window::ancestors(&process_table(), pid)
}

/// Visible top-level windows that are nobody's dialog and have a title:
/// (handle, process ID, title).
fn top_windows() -> Vec<(isize, u32, String)> {
    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = unsafe { &mut *(lparam.0 as *mut Vec<(isize, u32, String)>) };
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || GetWindow(hwnd, GW_OWNER).is_ok() {
                return true.into();
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
            let mut text = [0u16; 512];
            let len = GetWindowTextW(hwnd, &mut text);
            if len > 0 {
                list.push((hwnd.0 as isize, pid, String::from_utf16_lossy(&text[..len as usize])));
            }
        }
        true.into()
    }
    let mut list: Vec<(isize, u32, String)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut list as *mut _ as isize));
    }
    list
}

/// The first of `pids` that owns a window.
pub fn first_with_window(pids: &[u32]) -> Option<u32> {
    let windows = top_windows();
    pids.iter().copied().find(|pid| windows.iter().any(|(_, owner, _)| owner == pid))
}

/// What a session remembers: the ancestor that owns a window, or nothing.
pub fn window_owners(ancestors: &[u32]) -> Vec<u32> {
    first_with_window(ancestors).into_iter().collect()
}

pub(crate) fn bring_forward(raw: isize) -> bool {
    let hwnd = HWND(raw as *mut _);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }

        // The island window has WS_EX_NOACTIVATE, so clicks on it do not make Coucou
        // the active foreground window. Windows blocks SetForegroundWindow unless the
        // calling thread is attached to the foreground thread or owns foreground rights.
        let fg_hwnd = GetForegroundWindow();
        if fg_hwnd == hwnd {
            return true;
        }

        let cur_thread = GetCurrentThreadId();
        let fg_thread = if fg_hwnd.0.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg_hwnd, None)
        };
        let target_thread = GetWindowThreadProcessId(hwnd, None);

        let attached_fg = if fg_thread != 0 && fg_thread != cur_thread {
            AttachThreadInput(cur_thread, fg_thread, true).as_bool()
        } else {
            false
        };

        let attached_target = if target_thread != 0 && target_thread != cur_thread && target_thread != fg_thread {
            AttachThreadInput(cur_thread, target_thread, true).as_bool()
        } else {
            false
        };

        let _ = BringWindowToTop(hwnd);
        let ok = SetForegroundWindow(hwnd).as_bool();

        if attached_target {
            let _ = AttachThreadInput(cur_thread, target_thread, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_thread, fg_thread, false);
        }

        ok || GetForegroundWindow() == hwnd
    }
}

/// Brings `pid`'s window forward — the one titled after `folder` if there are several.
pub fn focus_process_window(pid: u32, folder: &str) -> bool {
    let candidates: Vec<(isize, String)> = top_windows()
        .into_iter()
        .filter(|(_, owner, _)| *owner == pid)
        .map(|(hwnd, _, title)| (hwnd, title))
        .collect();
    session_window::pick_window(&candidates, folder).is_some_and(|hwnd| bring_forward(*hwnd))
}

/// Brings forward the window a session remembered (`window_owners`).
pub fn focus_session_window(owners: &[u32], folder: &str) -> bool {
    owners.first().is_some_and(|pid| focus_process_window(*pid, folder))
}

/// Brings forward the window of a running app, by executable name.
fn focus_app(exe: &str) -> bool {
    let pids: Vec<u32> = process_table()
        .into_iter()
        .filter(|(_, p)| p.exe.eq_ignore_ascii_case(exe))
        .map(|(pid, _)| pid)
        .collect();
    top_windows()
        .into_iter()
        .find(|(_, owner, _)| pids.contains(owner))
        .is_some_and(|(hwnd, _, _)| bring_forward(hwnd))
}

/// The Claude desktop app: brought forward when it runs (Claude Code's own
/// `claude.exe` has no window of its own, so it is never the one picked),
/// started from the Squirrel path or its registered MSIX protocol otherwise.
pub fn open_claude_desktop() -> bool {
    open_claude_with(
        || focus_app("claude.exe"),
        || {
            std::env::var_os("LOCALAPPDATA").is_some_and(|base| {
                let exe = PathBuf::from(base).join("AnthropicClaude").join("claude.exe");
                exe.is_file() && Command::new(exe).spawn().is_ok()
            })
        },
        activate_claude_protocol,
    )
}

fn open_claude_with(
    focus: impl FnOnce() -> bool,
    squirrel: impl FnOnce() -> bool,
    protocol: impl FnOnce() -> bool,
) -> bool {
    focus() || squirrel() || protocol()
}

/// The MSIX manifest registers `claude`; let Windows resolve its current install.
fn activate_claude_protocol() -> bool {
    open_shell_target("claude://")
}

/// Opens one destination through the shell's registered handler.
pub fn open_shell_target(target: &str) -> bool {
    let target = HSTRING::from(target);
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        // A Tauri thread may already use MTA. Keep that apartment: the Shell can
        // delegate activation, and we must not uninitialize someone else's COM.
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return false;
        }
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC,
            lpVerb: w!("open"),
            lpFile: PCWSTR(target.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        let opened = ShellExecuteExW(&mut info).is_ok();
        if initialized.is_ok() {
            CoUninitialize();
        }
        opened
    }
}

// ── New Claude Code session (launch.rs) ───────────────────────────────────────

/// Windows Terminal's `wt.exe`, when it is installed: on %PATH%, or as the
/// app execution alias the Store package puts in WindowsApps (a reparse point,
/// so it is looked at without being followed).
pub fn windows_terminal() -> Option<PathBuf> {
    find_on_path("wt").or_else(|| {
        let alias = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join("Microsoft")
            .join("WindowsApps")
            .join("wt.exe");
        std::fs::symlink_metadata(&alias).is_ok().then_some(alias)
    })
}

/// "Choose a folder…": the system's folder picker (IFileOpenDialog with
/// FOS_PICKFOLDERS), over the island, `start` open in it. Runs on a thread of
/// its own, in a single-threaded apartment as the Shell's dialogs want.
pub fn pick_folder(app: &AppHandle, start: Option<&str>, title: &str) -> Option<String> {
    pick_destination(app.get_webview_window(crate::island::WINDOW_LABEL), start, title, true)
}

pub fn pick_launcher_destination(app: &AppHandle, folder: bool, title: &str) -> Option<String> {
    pick_destination(app.get_webview_window(crate::HUB_LABEL), None, title, folder)
}

fn pick_destination(
    owner: Option<WebviewWindow>,
    start: Option<&str>,
    title: &str,
    folder: bool,
) -> Option<String> {
    use ::windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use ::windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use ::windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_FORCEFILESYSTEM,
        FOS_FILEMUSTEXIST, FOS_NODEREFERENCELINKS, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    let owner = owner
        .and_then(|w| hwnd_of(&w))
        .map(|h| h.0 as isize);
    let start = start.map(HSTRING::from);
    let title = HSTRING::from(title);
    std::thread::spawn(move || unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return None;
        }
        let picked = (|| -> Option<String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            let options = dialog.GetOptions().ok()? | FOS_FORCEFILESYSTEM;
            if folder {
                dialog.SetOptions(options | FOS_PICKFOLDERS).ok()?;
            } else {
                dialog.SetOptions(options | FOS_FILEMUSTEXIST | FOS_NODEREFERENCELINKS).ok()?;
                dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                    pszName: w!("*.exe, *.lnk"),
                    pszSpec: w!("*.exe;*.lnk"),
                }]).ok()?;
            }
            let _ = dialog.SetTitle(&title);
            if let Some(start) = &start {
                if let Ok(folder) = SHCreateItemFromParsingName::<_, _, IShellItem>(start, None) {
                    let _ = dialog.SetFolder(&folder);
                }
            }
            // Cancelled: an error, and nothing picked.
            dialog.Show(owner.map(|raw| HWND(raw as *mut _))).ok()?;
            let item = dialog.GetResult().ok()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let path = name.to_string().ok();
            CoTaskMemFree(Some(name.0 as *const _));
            path
        })();
        if initialized.is_ok() {
            CoUninitialize();
        }
        picked
    })
    .join()
    .ok()
    .flatten()
}

#[cfg(test)]
mod claude_launch_tests {
    use super::open_claude_with;
    use std::cell::RefCell;

    #[test]
    fn tries_launchers_in_order_and_stops_after_success() {
        for (focus, squirrel, protocol, expected, calls) in [
            (true, true, true, true, vec!["focus"]),
            (false, true, true, true, vec!["focus", "squirrel"]),
            (false, false, true, true, vec!["focus", "squirrel", "protocol"]),
            (false, false, false, false, vec!["focus", "squirrel", "protocol"]),
        ] {
            let seen = RefCell::new(Vec::new());
            let result = open_claude_with(
                || {
                    seen.borrow_mut().push("focus");
                    focus
                },
                || {
                    seen.borrow_mut().push("squirrel");
                    squirrel
                },
                || {
                    seen.borrow_mut().push("protocol");
                    protocol
                },
            );
            assert_eq!(result, expected);
            assert_eq!(seen.into_inner(), calls);
        }
    }
}

// ── Global shortcuts ──────────────────────────────────────────────────────────

/// RegisterHotKey works in every Windows session.
pub fn global_shortcuts_blocked() -> Option<&'static str> {
    None
}

/// The character Ctrl+Alt(+Shift)+`vk` types on one of the installed keyboard
/// layouts, if any. Windows reads Ctrl+Alt as AltGr, so registering such a
/// combination as a global shortcut would stop the user typing that character
/// (AltGr+E is € on most European layouts, AltGr+A is ą in Polish).
pub fn ctrl_alt_types(vk: u16, shift: bool) -> Option<String> {
    let mut layouts = [HKL::default(); 32];
    let count = unsafe { GetKeyboardLayoutList(Some(&mut layouts[..])) };
    let count = usize::try_from(count).unwrap_or(0).min(layouts.len());

    let mut state = [0u8; 256];
    state[VK_CONTROL.0 as usize] = 0x80;
    state[VK_MENU.0 as usize] = 0x80;
    if shift {
        state[VK_SHIFT.0 as usize] = 0x80;
    }
    for &layout in &layouts[..count] {
        let scan = unsafe { MapVirtualKeyExW(u32::from(vk), MAPVK_VK_TO_VSC, Some(layout)) };
        let mut buf = [0u16; 8];
        // Flag 0x4: leave the keyboard state alone, so a dead key met here
        // doesn't change what the user types next (Windows 10 1607 and later).
        let n = unsafe { ToUnicodeEx(u32::from(vk), scan, &state, &mut buf, 0x4, Some(layout)) };
        let typed = match n {
            // A dead key (´ ^ ¨…) is still something the user types with it.
            n if n < 0 => String::from_utf16_lossy(&buf[..1]),
            0 => continue,
            n => String::from_utf16_lossy(&buf[..(n as usize).min(buf.len())]),
        };
        if typed.chars().any(|c| !c.is_control()) {
            return Some(typed);
        }
    }
    None
}

// ── Desktop Mochi window ──────────────────────────────────────────────────────

/// Windows places a window wherever it is asked, and the cursor poll is there.
pub fn desktop_mode() -> super::DesktopMode {
    super::DesktopMode::Poll
}

/// Same window styles as the island: never takes focus, never in Alt-Tab (it
/// is created without a taskbar button).
pub fn prepare_desktop_window(win: &WebviewWindow, _mode: super::DesktopMode) -> bool {
    make_non_activating(win);
    true
}

/// The cursor poll toggles WS_EX_TRANSPARENT from the body hit test instead.
pub fn set_desktop_shape(_win: &WebviewWindow, _shape: super::MouseShape) {}

/// Layer-shell only (Linux).
pub fn set_layer_margins(_win: &WebviewWindow, _x: f64, _y: f64) {}

/// Layer-shell only (Linux).
pub fn set_layer_overlay(_win: &WebviewWindow, _on: bool) {}

/// Layer-shell only (Linux): the logical size of the display the island is on.
pub fn layer_display(_island: &WebviewWindow, _mochi: &WebviewWindow) -> Option<(f64, f64)> {
    None
}

// ── Flow dictation's pill ─────────────────────────────────────────────────────
// On Windows the pill is placed with set_position and a cursor poll decides
// click-through (flow/pill.rs), like the island.

pub fn prepare_pill_window(win: &WebviewWindow, _mode: super::DesktopMode) -> bool {
    make_non_activating(win);
    let _ = win.set_ignore_cursor_events(true);
    true
}

pub fn set_pill_edge(_win: &WebviewWindow, _edge: &str) {}

pub fn set_pill_input(_win: &WebviewWindow, _rects: Vec<(f64, f64, f64, f64)>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_private_dir_applies_protected_owner_dacl() {
        use ::windows::Win32::Security::Authorization::GetNamedSecurityInfoW;
        use ::windows::Win32::Security::{GetSecurityDescriptorControl, SE_DACL_PROTECTED};

        let dir = std::env::temp_dir().join(format!("coucou-acl-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        ensure_private_dir(&dir).unwrap();

        let path_wide = HSTRING::from(dir.as_os_str());
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let err = unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut sd,
            )
        };
        assert_eq!(err.0, 0);
        let mut ctrl = 0u16;
        let mut rev = 0u32;
        unsafe {
            GetSecurityDescriptorControl(sd, &mut ctrl, &mut rev).unwrap();
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
        assert_ne!(ctrl & SE_DACL_PROTECTED.0, 0, "DACL inheritance should be disabled");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn private_pipe_authenticates_same_user_client() {
        use std::os::windows::io::AsRawHandle;

        let name = format!(r"\\.\pipe\coucou-sec-test-{}", std::process::id());
        let server = create_private_pipe(&name, true).unwrap();
        let client = std::fs::OpenOptions::new().read(true).write(true).open(&name).unwrap();
        assert!(pipe_client_is_same_user(server.as_raw_handle()));
        drop(client);
        drop(server);
    }
}
