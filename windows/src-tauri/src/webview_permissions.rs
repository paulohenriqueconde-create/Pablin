use tauri::{AppHandle, Url};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2PermissionRequestedEventArgs3, COREWEBVIEW2_PERMISSION_KIND,
    COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION,
    COREWEBVIEW2_PERMISSION_STATE_ALLOW,
};
use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
use wv2_core::{Interface, PWSTR};

use crate::island::{self, WINDOW_LABEL};

fn island_url(app: &AppHandle) -> Url {
    #[cfg(dev)]
    if let Some(url) = &app.config().build.dev_url {
        return url.clone();
    }

    let https = app
        .config()
        .app
        .windows
        .iter()
        .any(|window| window.label == WINDOW_LABEL && window.use_https_scheme);
    let url = if https {
        "https://tauri.localhost"
    } else {
        "http://tauri.localhost"
    };
    Url::parse(url).expect("valid built-in app URL")
}

pub fn install(app: &AppHandle) {
    let Some(window) = island::window(app) else {
        return;
    };
    let origin = island_url(app).origin();
    let result = window.with_webview(move |webview| unsafe {
        let core = match webview.controller().CoreWebView2() {
            Ok(core) => core,
            Err(err) => {
                crate::log::line(format!("webview permissions: {err}"));
                return;
            }
        };

        let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            if kind != COREWEBVIEW2_PERMISSION_KIND_CAMERA
                && kind != COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION
            {
                return Ok(());
            }

            let mut raw_uri = PWSTR::null();
            args.Uri(&mut raw_uri)?;
            let uri = take_pwstr(raw_uri);
            if !Url::parse(&uri).is_ok_and(|url| url.origin() == origin) {
                return Ok(());
            }

            if let Ok(args) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                args.SetSavesInProfile(false)?;
            }
            args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)
        }));

        let mut token = 0i64;
        if let Err(err) = core.add_PermissionRequested(&handler, &mut token) {
            crate::log::line(format!("webview permissions: {err}"));
        }
    });
    if let Err(err) = result {
        crate::log::line(format!("webview permissions: {err}"));
    }
}
