//! Read-only Pulso requests, issued by the island or the Settings test button.

use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::{HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, COOKIE, LOCATION, ORIGIN};
use reqwest::{Client, ClientBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tauri::{State, WebviewWindow};
use tokio::sync::Mutex;

const HOST: &str = "https://infraservices-pulse.webrota.com.br";
const KEY: &str = "pulso-credential";
const LOGIN: &str = "/api/auth/login";
const LOGIN_PREFIX: &str = "Login ";
const SEARCH: &str = "/api/devices/search";
const MAX_RESPONSE: usize = 512 * 1024;

fn client_builder() -> ClientBuilder {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
}

static CLIENT: LazyLock<Option<Client>> = LazyLock::new(|| client_builder().build().ok());
static SESSION: Mutex<Session> = Mutex::const_new(Session {
    login: None,
    revision: 0,
});

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Error {
    Unavailable,
    Disabled,
    MissingCredential,
    InvalidCredential,
    InvalidLogin,
    LoginRejected,
    CredentialStore,
    SessionExpired,
    InvalidQuery,
    NoDevice,
    RateLimited,
    InvalidResponse,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    Login,
    Bearer,
    Cookie,
}

#[derive(Deserialize, Serialize)]
struct LoginCredentials {
    login: String,
    password: String,
}

fn header_input(value: &str) -> Result<&str, Error> {
    let value = value.trim();
    if value.len() > 2_400 || !value.bytes().all(|ch| (32..=126).contains(&ch)) {
        return Err(Error::InvalidCredential);
    }
    Ok(value)
}

fn encode_credential(
    kind: CredentialKind,
    username: Option<String>,
    value: String,
) -> Result<String, Error> {
    let secret = match kind {
        CredentialKind::Login => {
            let username = username.as_deref().unwrap_or_default().trim();
            if username.is_empty()
                || username.chars().count() > 320
                || username.chars().any(char::is_control)
                || value.is_empty()
                || value.len() > 2_560
            {
                return Err(Error::InvalidLogin);
            }
            let credentials = LoginCredentials {
                login: username.to_owned(),
                password: value,
            };
            let json = serde_json::to_string(&credentials).map_err(|_| Error::InvalidLogin)?;
            let stored = format!("{LOGIN_PREFIX}{json}");
            // Windows limits a generic credential blob to 2560 bytes.
            if stored.len() > 2_560 {
                return Err(Error::InvalidLogin);
            }
            stored
        }
        CredentialKind::Bearer => {
            let value = header_input(&value)?;
            let token = value.strip_prefix("Bearer ").unwrap_or(value).trim();
            if token.is_empty() || token.chars().any(char::is_whitespace) {
                return Err(Error::InvalidCredential);
            }
            format!("Bearer {token}")
        }
        CredentialKind::Cookie => {
            let value = header_input(&value)?;
            if !value.split(';').all(|part| {
                part.trim().split_once('=').is_some_and(|(name, value)| {
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
                        && !value.trim().is_empty()
                })
            }) {
                return Err(Error::InvalidCredential);
            }
            format!("Cookie {value}")
        }
    };
    Ok(secret)
}

async fn stored_credential() -> Result<Option<String>, Error> {
    tauri::async_runtime::spawn_blocking(|| {
        let entry = crate::secrets::internal_entry(KEY).map_err(|_| Error::CredentialStore)?;
        match entry.get_secret() {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| Error::CredentialStore),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(Error::CredentialStore),
        }
    })
    .await
    .map_err(|_| Error::CredentialStore)?
}

fn authorization(stored: &str) -> Result<(HeaderName, HeaderValue), Error> {
    let (name, value) = if let Some(cookie) = stored.strip_prefix("Cookie ") {
        (COOKIE, cookie)
    } else if stored.starts_with("Bearer ") {
        (AUTHORIZATION, stored)
    } else {
        return Err(Error::InvalidCredential);
    };
    let mut value = HeaderValue::from_str(value).map_err(|_| Error::InvalidCredential)?;
    value.set_sensitive(true);
    Ok((name, value))
}

fn url(path: &str, query: Option<&str>) -> Result<Url, Error> {
    let mut url = Url::parse(HOST).map_err(|_| Error::Unavailable)?;
    url.set_path(path);
    if let Some(q) = query {
        url.query_pairs_mut().append_pair("q", q);
    }
    Ok(url)
}

struct LoginSession {
    client: Client,
    cookies: Arc<Jar>,
}

async fn login(credentials: &LoginCredentials, api_url: &Url) -> Result<LoginSession, Error> {
    let cookies = Arc::new(Jar::default());
    let client = client_builder()
        .cookie_provider(cookies.clone())
        .build()
        .map_err(|_| Error::Unavailable)?;
    let response = client
        .post(url(LOGIN, None)?)
        .header(ACCEPT, "application/json")
        .header(ORIGIN, HOST)
        .json(credentials)
        .send()
        .await
        .map_err(|_| Error::Unavailable)?;
    match response.status() {
        StatusCode::BAD_REQUEST
        | StatusCode::UNAUTHORIZED
        | StatusCode::FORBIDDEN
        | StatusCode::UNPROCESSABLE_ENTITY => Err(Error::LoginRejected),
        StatusCode::TOO_MANY_REQUESTS => Err(Error::RateLimited),
        status if status.is_success() => {
            cookies.cookies(api_url).ok_or(Error::InvalidResponse)?;
            Ok(LoginSession { client, cookies })
        }
        _ => Err(Error::Unavailable),
    }
}

struct Session {
    login: Option<Arc<LoginSession>>,
    revision: u64,
}

impl Session {
    fn reset(&mut self) {
        self.login = None;
        self.revision = self.revision.wrapping_add(1);
    }

    // Hold the async lock during login so concurrent searches share one session.
    async fn authentication(&mut self, api_url: &Url) -> Result<Authentication, Error> {
        if let Some(session) = &self.login {
            if session.cookies.cookies(api_url).is_some() {
                return Ok(Authentication::Session(session.clone(), self.revision));
            }
            self.login = None;
        }
        let stored = stored_credential().await?.ok_or(Error::MissingCredential)?;
        if let Some(json) = stored.strip_prefix(LOGIN_PREFIX) {
            let credentials = serde_json::from_str(json).map_err(|_| Error::InvalidLogin)?;
            let session = Arc::new(login(&credentials, api_url).await?);
            self.login = Some(session.clone());
            Ok(Authentication::Session(session, self.revision))
        } else {
            let (name, value) = authorization(&stored)?;
            Ok(Authentication::Manual(name, value))
        }
    }
}

enum Authentication {
    Session(Arc<LoginSession>, u64),
    Manual(HeaderName, HeaderValue),
}

impl Authentication {
    async fn get(&self, url: Url) -> Result<Response, Error> {
        let request = match self {
            Self::Session(session, _) => session.client.get(url),
            Self::Manual(name, value) => CLIENT
                .as_ref()
                .ok_or(Error::Unavailable)?
                .get(url)
                .header(name.clone(), value.clone()),
        };
        request
            .header(ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| Error::Unavailable)
    }
}

async fn get(path: &str, query: Option<&str>) -> Result<Response, Error> {
    let url = url(path, query)?;
    let authentication = SESSION.lock().await.authentication(&url).await?;
    let response = authentication.get(url.clone()).await?;
    let Authentication::Session(previous, revision) = authentication else {
        return Ok(response);
    };
    if !session_expired(&response) {
        return Ok(response);
    }
    drop(response);
    let renewed = {
        let mut session = SESSION.lock().await;
        // A credential update must not retry an old account's request as a new account.
        if session.revision != revision {
            return Err(Error::SessionExpired);
        }
        if session
            .login
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, &previous))
        {
            session.login = None;
        }
        session.authentication(&url).await?
    };
    renewed.get(url).await
}

fn session_expired(response: &Response) -> bool {
    matches!(
        response.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ) || (response.status().is_redirection()
        && response
            .headers()
            .get(LOCATION)
            .and_then(|location| location.to_str().ok())
            .and_then(|location| response.url().join(location).ok())
            .is_some_and(|url| url.origin() == response.url().origin() && url.path() == "/login"))
}

fn checked(response: Response) -> Result<Response, Error> {
    if session_expired(&response) {
        return Err(Error::SessionExpired);
    }
    match response.status() {
        StatusCode::NOT_FOUND => Err(Error::NoDevice),
        StatusCode::TOO_MANY_REQUESTS => Err(Error::RateLimited),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => Err(Error::InvalidQuery),
        status if status.is_success() => Ok(response),
        _ => Err(Error::Unavailable),
    }
}

async fn read<T: serde::de::DeserializeOwned>(response: Response) -> Result<T, Error> {
    let bytes = crate::net::read_capped(checked(response)?, MAX_RESPONSE)
        .await
        .map_err(|_| Error::InvalidResponse)?;
    serde_json::from_slice(&bytes).map_err(|_| Error::InvalidResponse)
}

#[derive(Deserialize, Serialize)]
pub struct Device {
    id: u64,
    plate: Option<String>,
    serial: Option<String>,
    imei: Option<String>,
    model: Option<String>,
    status: Option<String>,
    #[serde(rename(serialize = "statusLabel"))]
    status_label: Option<String>,
}

#[derive(Deserialize)]
struct Search {
    results: Vec<Device>,
}

#[derive(Deserialize, Serialize)]
pub struct Signal {
    latitude: Option<f64>,
    longitude: Option<f64>,
    ignition: Option<u8>,
    #[serde(rename(serialize = "dateTime"))]
    date_time: Option<String>,
    #[serde(rename(serialize = "receivedAt"))]
    received_at: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct Detail {
    device: Device,
    last: Option<Signal>,
    #[serde(rename(serialize = "lastSeen"))]
    last_seen: Option<String>,
}

fn settings_window(window: &WebviewWindow) -> Result<(), Error> {
    (cfg!(windows) && window.label() == crate::HUB_LABEL)
        .then_some(())
        .ok_or(Error::Unavailable)
}

fn island(window: &WebviewWindow, shared: &crate::Shared) -> Result<(), Error> {
    if !cfg!(windows) || window.label() != crate::island::WINDOW_LABEL {
        return Err(Error::Unavailable);
    }
    shared
        .settings
        .lock()
        .unwrap()
        .pulso_enabled
        .then_some(())
        .ok_or(Error::Disabled)
}

#[tauri::command]
pub async fn search_pulso_devices(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    query: String,
) -> Result<Vec<Device>, Error> {
    island(&window, &shared)?;
    let query = query.trim();
    if !(2..=80).contains(&query.chars().count()) || query.chars().any(char::is_control) {
        return Err(Error::InvalidQuery);
    }
    let mut result: Search = read(get(SEARCH, Some(query)).await?).await?;
    result.results.truncate(50);
    Ok(result.results)
}

#[tauri::command]
pub async fn get_pulso_device_detail(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    id: u64,
) -> Result<Detail, Error> {
    island(&window, &shared)?;
    if id == 0 {
        return Err(Error::NoDevice);
    }
    read(get(&format!("/api/devices/{id}"), None).await?).await
}

#[tauri::command]
pub async fn pulso_credential_kind(window: WebviewWindow) -> Result<Option<CredentialKind>, Error> {
    settings_window(&window)?;
    let _session = SESSION.lock().await;
    Ok(stored_credential().await?.and_then(|stored| {
        if stored.starts_with(LOGIN_PREFIX) {
            Some(CredentialKind::Login)
        } else if stored.starts_with("Cookie ") {
            Some(CredentialKind::Cookie)
        } else if stored.starts_with("Bearer ") {
            Some(CredentialKind::Bearer)
        } else {
            None
        }
    }))
}

#[tauri::command]
pub async fn pulso_set_credential(
    window: WebviewWindow,
    kind: CredentialKind,
    value: String,
    username: Option<String>,
) -> Result<(), Error> {
    settings_window(&window)?;
    let stored = encode_credential(kind, username, value)?;
    let mut session = SESSION.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::secrets::internal_entry(KEY).map_err(|_| Error::CredentialStore)?;
        // Store ASCII bytes so long headers fit in the native credential blob.
        entry
            .set_secret(stored.as_bytes())
            .map_err(|_| Error::CredentialStore)
    })
    .await
    .map_err(|_| Error::CredentialStore)??;
    session.reset();
    Ok(())
}

#[tauri::command]
pub async fn pulso_clear_credential(window: WebviewWindow) -> Result<(), Error> {
    settings_window(&window)?;
    let mut session = SESSION.lock().await;
    tauri::async_runtime::spawn_blocking(|| crate::secrets::set_internal(KEY, ""))
        .await
        .map_err(|_| Error::CredentialStore)?
        .map_err(|_| Error::CredentialStore)?;
    session.reset();
    Ok(())
}

#[tauri::command]
pub async fn pulso_test_connection(window: WebviewWindow) -> Result<(), Error> {
    settings_window(&window)?;
    let response = get(SEARCH, Some("")).await?;
    let response = if matches!(
        response.status(),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
    ) {
        // Keep the connection check on the search endpoint if it requires a term.
        get(SEARCH, Some("00000000000000000000")).await?
    } else {
        response
    };
    read::<Search>(response).await?;
    Ok(())
}
