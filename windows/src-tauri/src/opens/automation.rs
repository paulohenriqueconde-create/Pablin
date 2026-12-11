//! Invoke only the visible webphone controls of an Opens Manager browser tab.

use super::{same_extension, same_number, Action};
use crate::opens::Error;
use std::time::{Duration, Instant};
use windows::core::{Interface, BOOL, BSTR};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, TRUE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEINPUT, VK_LBUTTON,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetCursorPos, GetForegroundWindow, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, SetCursorPos, WindowFromPoint, GA_ROOT,
};

const BROWSERS: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "firefox.exe",
    "brave.exe",
    "vivaldi.exe",
    "opera.exe",
];
const ADDRESS: &[&str] = &[
    "Address and search bar",
    "Address Bar",
    "Search or enter address",
    "Barra de endereços e pesquisa",
    "Barra de endereço e pesquisa",
    "Barra de endereços",
    "Pesquisar ou digitar endereço",
];
const ANSWER: &[&str] = &[
    "Atender",
    "Atender chamada",
    "Atender ligação",
    "Answer call",
    "Answer",
    "phone",
];
const RED: &[&str] = &[
    "Recusar",
    "Recusar chamada",
    "Rejeitar chamada",
    "Desligar",
    "Desligar chamada",
    "Encerrar chamada",
    "Decline",
    "Decline call",
    "Hang up",
    "End call",
    "call_end",
];
const SURVEY: &[&str] = &[
    "Enviar para avaliação",
    "Enviar para CSAT",
    "Send to survey",
    "perm_phone_msg",
];

#[derive(Clone, Copy)]
pub(super) struct CallIdentity<'a> {
    pub number: Option<&'a str>,
    pub callback_extension: Option<&'a str>,
    pub confirmed_callback: bool,
}

struct Control {
    button: IUIAutomationElement,
    physical: bool,
}

struct Com(bool);
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

pub(super) fn with_com<T>(work: impl FnOnce() -> T) -> T {
    let _com = Com(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
    work()
}

fn windows() -> Vec<HWND> {
    unsafe extern "system" fn visit(hwnd: HWND, param: LPARAM) -> BOOL {
        let handles = unsafe { &mut *(param.0 as *mut Vec<HWND>) };
        if unsafe { IsWindowVisible(hwnd) }.as_bool() {
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
            if pid != 0 && crate::platform::process_has_image(pid, BROWSERS) {
                handles.push(hwnd);
            }
        }
        TRUE
    }
    let mut handles = Vec::new();
    unsafe {
        let _ = EnumWindows(
            Some(visit),
            LPARAM((&mut handles as *mut Vec<HWND>) as isize),
        );
        let foreground = GetForegroundWindow();
        handles.sort_by_key(|hwnd| *hwnd != foreground);
    }
    handles
}

fn typed(uia: &IUIAutomation, kind: UIA_CONTROLTYPE_ID) -> Option<IUIAutomationCondition> {
    unsafe {
        uia.CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(kind.0))
            .ok()
    }
}

fn named(
    uia: &IUIAutomation,
    kind: UIA_CONTROLTYPE_ID,
    names: &[&str],
) -> Option<IUIAutomationCondition> {
    let mut conditions = names.iter().map(|name| unsafe {
        uia.CreatePropertyConditionEx(
            UIA_NamePropertyId,
            &VARIANT::from(BSTR::from(*name)),
            PropertyConditionFlags_IgnoreCase,
        )
        .ok()
    });
    let mut condition = conditions.next()??;
    for next in conditions {
        condition = unsafe { uia.CreateOrCondition(&condition, &next?).ok()? };
    }
    unsafe { uia.CreateAndCondition(&typed(uia, kind)?, &condition).ok() }
}

fn all(
    root: &IUIAutomationElement,
    condition: &IUIAutomationCondition,
    limit: i32,
) -> Vec<IUIAutomationElement> {
    unsafe {
        let Ok(elements) = root.FindAll(TreeScope_Descendants, condition) else {
            return Vec::new();
        };
        (0..elements.Length().unwrap_or(0).min(limit))
            .filter_map(|i| elements.GetElement(i).ok())
            .collect()
    }
}

fn visible(element: &IUIAutomationElement) -> bool {
    unsafe { element.CurrentIsOffscreen().is_ok_and(|off| !off.as_bool()) }
}

fn name(element: &IUIAutomationElement) -> String {
    unsafe {
        element
            .CurrentName()
            .ok()
            .map(|name| name.to_string())
            .unwrap_or_default()
    }
}

fn icon_button_name(uia: &IUIAutomation, element: &IUIAutomationElement) -> String {
    let label = name(element);
    if !label.trim().is_empty() {
        return label.trim().to_owned();
    }
    // Chromium can expose an Opens Material Icon as a Text child of an unnamed button.
    typed(uia, UIA_TextControlTypeId)
        .into_iter()
        .flat_map(|kind| all(element, &kind, 4))
        .map(|child| name(&child))
        .find(|label| ["phone", "call_end"].contains(&label.trim()))
        .unwrap_or_default()
        .trim()
        .to_owned()
}

fn opens_address(value: &str) -> bool {
    let value = value.trim();
    let owned;
    let url = if value.starts_with("manager.opens.com.br") {
        owned = format!("https://{value}");
        owned.as_str()
    } else {
        value
    };
    reqwest::Url::parse(url).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some("manager.opens.com.br")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn browser_chrome(uia: &IUIAutomation, element: &IUIAutomationElement) -> bool {
    let Ok(walker) = (unsafe { uia.ControlViewWalker() }) else {
        return false;
    };
    let mut node = element.clone();
    for _ in 0..16 {
        let Ok(parent) = (unsafe { walker.GetParentElement(&node) }) else {
            return false;
        };
        match unsafe { parent.CurrentControlType() } {
            Ok(kind) if kind == UIA_DocumentControlTypeId => return false,
            Ok(kind) if kind == UIA_WindowControlTypeId => return true,
            Ok(_) => node = parent,
            Err(_) => return false,
        }
    }
    false
}

fn document_url(document: &IUIAutomationElement) -> Option<String> {
    unsafe {
        document
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .and_then(|pattern| pattern.CurrentValue())
            .or_else(|_| {
                document
                    .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                        UIA_LegacyIAccessiblePatternId,
                    )
                    .and_then(|pattern| pattern.CurrentValue())
            })
            .ok()
            .map(|value| value.to_string())
            .filter(|value| value.contains("://"))
    }
}

fn trusted_document(
    uia: &IUIAutomation,
    root: &IUIAutomationElement,
    address: &IUIAutomationCondition,
) -> Option<IUIAutomationElement> {
    let documents = typed(uia, UIA_DocumentControlTypeId)?;
    let mut unnamed_document = None;
    let mut ambiguous = false;
    for document in all(root, &documents, 16)
        .into_iter()
        .filter(|doc| visible(doc) && browser_chrome(uia, doc))
    {
        match document_url(&document) {
            Some(url) if opens_address(&url) => return Some(document),
            Some(_) => {}
            None => ambiguous |= unnamed_document.replace(document).is_some(),
        }
    }
    let known_address = !ambiguous
        && all(root, address, 8).iter().any(|bar| unsafe {
            visible(bar)
                && browser_chrome(uia, bar)
                && bar
                    .CurrentHasKeyboardFocus()
                    .is_ok_and(|focused| !focused.as_bool())
                && bar
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .and_then(|pattern| pattern.CurrentValue())
                    .is_ok_and(|value| opens_address(&value.to_string()))
        });
    known_address.then_some(unnamed_document).flatten()
}

fn grouped_scope(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
    sibling: &IUIAutomationCondition,
) -> Option<IUIAutomationElement> {
    let walker = unsafe { uia.RawViewWalker().ok()? };
    let mut node = element.clone();
    for _ in 0..5 {
        node = unsafe { walker.GetParentElement(&node).ok()? };
        let kind = unsafe { node.CurrentControlType().ok()? };
        if kind == UIA_DocumentControlTypeId || kind == UIA_WindowControlTypeId {
            break;
        }
        if all(&node, sibling, 4).iter().any(visible) {
            return Some(node);
        }
    }
    None
}

fn caller_near(
    uia: &IUIAutomation,
    control: &IUIAutomationElement,
    identity: CallIdentity<'_>,
    require_incoming_title: bool,
) -> bool {
    if identity.number.is_none() && identity.callback_extension.is_none() && !require_incoming_title
    {
        return true;
    }
    let Some(text) = typed(uia, UIA_TextControlTypeId) else {
        return false;
    };
    let Ok(walker) = (unsafe { uia.RawViewWalker() }) else {
        return false;
    };
    let mut node = control.clone();
    let mut conflicting_caller = false;
    for _ in 0..8 {
        let Ok(parent) = (unsafe { walker.GetParentElement(&node) }) else {
            break;
        };
        let Ok(kind) = (unsafe { parent.CurrentControlType() }) else {
            break;
        };
        if kind == UIA_DocumentControlTypeId || kind == UIA_WindowControlTypeId {
            break;
        }
        let labels: Vec<_> = all(&parent, &text, 50)
            .iter()
            .filter(|el| visible(el))
            .map(name)
            .collect();
        if identity.number.is_some_and(|number| {
            labels
                .iter()
                .any(|label| phone_text(label) && same_number(label, number))
        }) {
            return true;
        }
        conflicting_caller |= labels.iter().any(|label| {
            phone_text(label)
                && label.bytes().filter(u8::is_ascii_digit).take(8).count() == 8
                && !identity
                    .callback_extension
                    .is_some_and(|extension| same_extension(label, extension))
        });
        if identity.callback_extension.is_some_and(|extension| {
            !conflicting_caller && labels.iter().any(|label| same_extension(label, extension))
        }) {
            return true;
        }
        if require_incoming_title
            && labels.iter().any(|label| {
                let label = label.to_lowercase();
                ["recebendo ligação", "chamada recebida", "incoming call"]
                    .iter()
                    .any(|prefix| label.starts_with(prefix))
            })
        {
            return true;
        }
        node = parent;
    }
    identity.confirmed_callback && !conflicting_caller
}

fn phone_text(text: &str) -> bool {
    text.len() <= 48
        && text
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_whitespace() || "+()-.".contains(c))
}

fn usable(element: &IUIAutomationElement) -> bool {
    visible(element) && unsafe { element.CurrentIsEnabled() }.is_ok_and(|enabled| enabled.as_bool())
}

fn same_element(uia: &IUIAutomation, a: &IUIAutomationElement, b: &IUIAutomationElement) -> bool {
    unsafe { uia.CompareElements(a, b) }.is_ok_and(|matched| matched.as_bool())
}

fn incoming_pair(
    uia: &IUIAutomation,
    document: &IUIAutomationElement,
    action: Action,
    identity: CallIdentity<'_>,
) -> Option<Control> {
    let index = match action {
        Action::Answer => 0,
        Action::Decline => 1,
        Action::Hangup if identity.callback_extension.is_some() => 1,
        _ => return None,
    };
    let signals = ["", "phone", "call_end"];
    let named_buttons = named(uia, UIA_ButtonControlTypeId, &signals)?;
    let named_icons = named(uia, UIA_TextControlTypeId, &signals[1..])?;
    let candidates = unsafe { uia.CreateOrCondition(&named_buttons, &named_icons).ok()? };
    let buttons = typed(uia, UIA_ButtonControlTypeId)?;
    let walker = unsafe { uia.RawViewWalker() }.ok()?;
    let mut matched: Option<IUIAutomationElement> = None;
    for mut group in all(document, &candidates, 48).into_iter().filter(usable) {
        for _ in 0..8 {
            let Ok(parent) = (unsafe { walker.GetParentElement(&group) }) else {
                break;
            };
            group = parent;
            let kind = unsafe { group.CurrentControlType() }.ok()?;
            if kind == UIA_DocumentControlTypeId || kind == UIA_WindowControlTypeId {
                break;
            }
            let row: Vec<_> = all(&group, &buttons, 12)
                .into_iter()
                .filter(usable)
                .collect();
            let [green, red] = row.as_slice() else {
                continue;
            };
            let left = icon_button_name(uia, green);
            let right = icon_button_name(uia, red);
            if !(left.is_empty() || ANSWER.iter().any(|name| left.eq_ignore_ascii_case(name)))
                || !(right.is_empty() || RED.iter().any(|name| right.eq_ignore_ascii_case(name)))
            {
                continue;
            }
            let (Ok(a), Ok(b)) = (unsafe { green.CurrentBoundingRectangle() }, unsafe {
                red.CurrentBoundingRectangle()
            }) else {
                continue;
            };
            if a.right > b.left || a.bottom <= b.top || b.bottom <= a.top {
                continue;
            }
            let target = &row[index];
            let needs_title = left.is_empty()
                && right.is_empty()
                && identity.number.is_none()
                && identity.callback_extension.is_none();
            let proof = CallIdentity {
                confirmed_callback: identity.confirmed_callback
                    && !(left.is_empty() && right.is_empty()),
                ..identity
            };
            if !caller_near(uia, target, proof, needs_title) {
                continue;
            }
            if matched
                .as_ref()
                .is_some_and(|previous| !same_element(uia, previous, target))
            {
                return None;
            }
            matched = Some(target.clone());
            break;
        }
    }
    matched.map(|button| Control {
        button,
        physical: false,
    })
}

fn legacy_incoming_control(
    uia: &IUIAutomation,
    document: &IUIAutomationElement,
    action: Action,
    identity: CallIdentity<'_>,
) -> Option<Control> {
    let green = named(uia, UIA_ButtonControlTypeId, ANSWER)?;
    // The older dialer puts its red action on a clickable container around this label.
    let red = named(uia, UIA_TextControlTypeId, &["Desligar"])?;
    let (target, sibling) = match action {
        Action::Answer => (&green, &red),
        Action::Decline => (&red, &green),
        Action::Hangup if identity.callback_extension.is_some() => (&red, &green),
        _ => return None,
    };
    let mut controls = all(document, target, 24).into_iter().filter(|control| {
        usable(control)
            && grouped_scope(uia, control, sibling).is_some()
            && caller_near(uia, control, identity, false)
    });
    let button = controls.next()?;
    controls.next().is_none().then_some(Control {
        button,
        physical: true,
    })
}

fn control(
    uia: &IUIAutomation,
    doc: &IUIAutomationElement,
    action: Action,
    identity: CallIdentity<'_>,
) -> Option<Control> {
    let answer = named(uia, UIA_ButtonControlTypeId, ANSWER)?;
    let red = named(uia, UIA_ButtonControlTypeId, RED)?;
    let survey;
    let (criteria, other) = match action {
        Action::Answer => (&answer, &red),
        Action::Decline | Action::Hangup => (&red, &answer),
        Action::Survey => {
            survey = named(uia, UIA_ButtonControlTypeId, SURVEY)?;
            (&survey, &red)
        }
    };
    let mut matched = None;
    if identity.callback_extension.is_some() {
        if let Some(pair) = incoming_pair(uia, doc, action, identity) {
            return Some(pair);
        }
    }
    for button in all(doc, criteria, 24) {
        if !usable(&button) {
            continue;
        }
        let paired = grouped_scope(uia, &button, other).is_some();
        let label = name(&button);
        let valid = match action {
            Action::Answer => paired || !label.eq_ignore_ascii_case("phone"),
            Action::Decline => {
                paired
                    || label.to_ascii_lowercase().starts_with("recus")
                    || label.to_ascii_lowercase().starts_with("rejeit")
                    || label.to_ascii_lowercase().starts_with("decline")
            }
            Action::Hangup => {
                (!paired || identity.callback_extension.is_some())
                    && !label.to_ascii_lowercase().starts_with("recus")
                    && !label.to_ascii_lowercase().starts_with("rejeit")
                    && !label.to_ascii_lowercase().starts_with("decline")
            }
            Action::Survey => paired || !label.eq_ignore_ascii_case("perm_phone_msg"),
        };
        let proof = CallIdentity {
            confirmed_callback: identity.confirmed_callback && paired,
            ..identity
        };
        if valid && caller_near(uia, &button, proof, false) {
            if matched
                .replace(Control {
                    button,
                    physical: false,
                })
                .is_some()
            {
                return None;
            }
        }
    }
    matched
        .or_else(|| incoming_pair(uia, doc, action, identity))
        .or_else(|| legacy_incoming_control(uia, doc, action, identity))
}

pub(super) fn invoke(
    action: Action,
    identity: CallIdentity<'_>,
    allow_tab_switch: bool,
    deadline: Instant,
    still_current: impl Fn() -> bool,
) -> Result<(), Error> {
    let _com = Com(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
    let uia: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
            .map_err(|_| Error::CallControl)?;
    if let Ok(timeout) = uia.cast::<IUIAutomation2>() {
        unsafe {
            let _ = timeout.SetConnectionTimeout(500);
            let _ = timeout.SetTransactionTimeout(600);
        }
    }
    let address = named(&uia, UIA_EditControlTypeId, ADDRESS).ok_or(Error::CallControl)?;
    let tabs = typed(&uia, UIA_TabItemControlTypeId).ok_or(Error::CallControl)?;
    let mut found = false;
    for hwnd in windows() {
        if Instant::now() >= deadline || !still_current() {
            break;
        }
        let Ok(root) = (unsafe { uia.ElementFromHandle(hwnd) }) else {
            continue;
        };
        if allow_tab_switch && unsafe { IsIconic(hwnd) }.as_bool() && opens_title(&name(&root)) {
            crate::platform::bring_forward(hwnd.0 as isize);
        }
        let mut document = trusted_document(&uia, &root, &address);
        if document.is_none() && allow_tab_switch {
            for tab in all(&root, &tabs, 48)
                .into_iter()
                .filter(|tab| opens_title(&name(tab)))
                .take(2)
            {
                if Instant::now() >= deadline || !still_current() {
                    break;
                }
                if let Ok(select) = unsafe {
                    tab.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                } {
                    if unsafe { select.Select() }.is_ok() {
                        document = trusted_document(&uia, &root, &address);
                        if document.is_some() {
                            break;
                        }
                    }
                }
            }
        }
        let Some(document) = document else {
            continue;
        };
        found = true;
        let Some(target) = control(&uia, &document, action, identity) else {
            continue;
        };
        let ready = || {
            Instant::now() < deadline
                && still_current()
                && usable(&target.button)
                && trusted_document(&uia, &root, &address)
                    .is_some_and(|current| same_element(&uia, &current, &document))
        };
        if !ready() {
            return Err(Error::CallChanged);
        }
        if target.physical {
            crate::platform::bring_forward(hwnd.0 as isize);
            let clicked = click_control(&uia, hwnd, &target.button, ready);
            if !matches!(clicked, Err(Error::CallControl)) {
                return clicked;
            }
        }
        if !ready() {
            return Err(Error::CallChanged);
        }
        if let Ok(pattern) = unsafe {
            target
                .button
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        } {
            unsafe { pattern.Invoke() }.map_err(|_| Error::CallInputUnconfirmed)?;
            // Opens replaces both incoming buttons with a spinner as soon as pickup starts.
            // Retry via real input only if the same verified button is still available.
            if !matches!(action, Action::Answer)
                || identity.callback_extension.is_none()
                || deadline.saturating_duration_since(Instant::now()) < Duration::from_millis(500)
            {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(350));
            if !ready()
                || !control(&uia, &document, action, identity)
                    .is_some_and(|current| same_element(&uia, &current.button, &target.button))
            {
                return Ok(());
            }
            crate::platform::bring_forward(hwnd.0 as isize);
            return click_control(&uia, hwnd, &target.button, ready)
                .map_err(|_| Error::CallInputUnconfirmed);
        }
        if !target.physical {
            crate::platform::bring_forward(hwnd.0 as isize);
            let clicked = click_control(&uia, hwnd, &target.button, ready);
            if !matches!(clicked, Err(Error::CallControl)) {
                return clicked;
            }
        }
        if ready()
            && unsafe { GetForegroundWindow() } == hwnd
            && unsafe { target.button.CurrentControlType() }
                .is_ok_and(|kind| kind == UIA_ButtonControlTypeId)
            && unsafe { target.button.SetFocus() }.is_ok()
            && unsafe { uia.GetFocusedElement() }
                .is_ok_and(|focused| same_element(&uia, &focused, &target.button))
            && ready()
            && unsafe { GetForegroundWindow() } == hwnd
        {
            return crate::platform::send_shortcut(0x0D, false, false, false)
                .then_some(())
                .ok_or(Error::CallInputUnconfirmed);
        }
        return Err(Error::CallInputBlocked);
    }
    Err(match (found, action) {
        (false, _) => Error::OpenPhone,
        (true, Action::Survey) => Error::SurveyUnavailable,
        (true, _) => Error::CallControl,
    })
}

fn opens_title(title: &str) -> bool {
    title
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|word| word == "opens")
}

fn click_control(
    uia: &IUIAutomation,
    hwnd: HWND,
    button: &IUIAutomationElement,
    still_current: impl Fn() -> bool,
) -> Result<(), Error> {
    let mut point = POINT::default();
    if !unsafe { button.GetClickablePoint(&mut point) }.is_ok_and(|available| available.as_bool()) {
        let rect = unsafe { button.CurrentBoundingRectangle() }.map_err(|_| Error::CallControl)?;
        if rect.left >= rect.right || rect.top >= rect.bottom {
            return Err(Error::CallControl);
        }
        point.x = rect.left + (rect.right - rect.left) / 2;
        point.y = rect.top + (rect.bottom - rect.top) / 2;
    }
    let walker = unsafe { uia.RawViewWalker() }.map_err(|_| Error::CallControl)?;
    let mut hit = unsafe { uia.ElementFromPoint(point) }.map_err(|_| Error::CallControl)?;
    let mut hit_button = false;
    for _ in 0..5 {
        if same_element(uia, &hit, button) {
            hit_button = true;
            break;
        }
        let Ok(parent) = (unsafe { walker.GetParentElement(&hit) }) else {
            break;
        };
        hit = parent;
    }
    let ready = || {
        still_current()
            && unsafe {
                GetForegroundWindow() == hwnd
                    && GetAncestor(WindowFromPoint(point), GA_ROOT) == hwnd
                    && GetAsyncKeyState(i32::from(VK_LBUTTON.0)) >= 0
            }
    };
    if !hit_button || !ready() {
        return Err(Error::CallControl);
    }

    let mut previous = POINT::default();
    let mouse = |flags| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    let up = mouse(MOUSEEVENTF_LEFTUP);
    let size = std::mem::size_of::<INPUT>() as i32;
    unsafe {
        GetCursorPos(&mut previous).map_err(|_| Error::CallControl)?;
        SetCursorPos(point.x, point.y).map_err(|_| Error::CallControl)?;
        let sent = if ready() {
            SendInput(&[mouse(MOUSEEVENTF_LEFTDOWN), up], size)
        } else {
            0
        };
        if sent == 1 {
            let _ = SendInput(&[up], size);
        }
        let mut cursor = POINT::default();
        if GetCursorPos(&mut cursor).is_ok() && cursor.x == point.x && cursor.y == point.y {
            let _ = SetCursorPos(previous.x, previous.y);
        }
        match sent {
            2 => Ok(()),
            1 => Err(Error::CallInputUnconfirmed),
            _ => Err(Error::CallControl),
        }
    }
}
