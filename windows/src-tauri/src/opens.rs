//! On-demand operators' pause and click-to-call requests to Opens Manager.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, ORIGIN};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::Mutex;

mod calls;

const KEY: &str = "opens-credential";
const SIP_KEY: &str = "opens-sip-password";
pub(crate) const SIP_WS_URL: &str = "wss://cl4750sr2.sip.opens.com.br:8089/ws";
pub(crate) const SIP_DOMAIN: &str = "cl4750sr2.sip.opens.com.br";
const LOGIN: &str = "https://manager.opens.com.br/auth/login";
const USER: &str = "https://cservice.opens.com.br/companies/users/search";
const PAUSE_STATUS: &str = "https://cservice.opens.com.br/companies/availability-records/pause";
const PAUSE_REASONS: &str = "https://cservice.opens.com.br/companies/pauses/type/public";
const PAUSE: &str = "https://cservice.opens.com.br/companies/users/pause";
const CHANGE_PAUSE: &str = "https://cservice.opens.com.br/companies/users/change-pause";
const STATE: &str = "https://cservice.opens.com.br/companies/users/state";
const UNPAUSE: &str = "https://cservice.opens.com.br/companies/users/unpause";
const CALL: &str = "https://calls.opens.com.br/api/v1/call";

static CLIENT: LazyLock<Option<Client>> = LazyLock::new(|| {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        // The call endpoint is a GET with side effects. Handle auth retries explicitly.
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .pool_max_idle_per_host(0)
        .build()
        .ok()
});

static SESSION: Mutex<Session> = Mutex::const_new(Session {
    revision: 0,
    token: None,
});

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Error {
    Unavailable,
    Disabled,
    MissingCredential,
    InvalidCredential,
    CredentialStore,
    LoginRejected,
    TokenRequired,
    SessionExpired,
    InvalidResponse,
    RateLimited,
    RequestRejected,
    InvalidPause,
    MissingExtension,
    InvalidNumber,
    DialUnconfirmed,
    DialHttp {
        status: u16,
        unconfirmed: bool,
    },
    CallChanged,
    OpenPhone,
    CallControl,
    CallInputUnconfirmed,
    CallInputBlocked,
    SurveyUnavailable,
    SipMissingCredential,
    SipInvalidServer,
    SipMicrophoneConsent,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PhoneMode {
    #[default]
    Webphone,
    Sip,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SipConfig {
    extension: String,
    password: String,
    domain: String,
    ws_url: String,
    microphone: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
struct SipScope {
    extension: String,
    domain: String,
    ws_url: String,
}

impl SipScope {
    fn read(shared: &crate::Shared) -> Result<Self, Error> {
        let settings = shared.settings.lock().map_err(|_| Error::Unavailable)?;
        Ok(Self {
            extension: settings.opens_extension.trim().to_owned(),
            domain: settings.opens_sip_domain.to_ascii_lowercase(),
            ws_url: settings.opens_sip_ws_url.clone(),
        })
    }
}

#[derive(Deserialize, Serialize)]
struct SipCredential {
    scope: SipScope,
    password: String,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    Login,
    Jwt,
}

#[derive(Deserialize, Serialize)]
struct Login {
    mail: String,
    password: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Credential {
    Login { login: Login },
    Jwt { token: String },
}

impl Credential {
    fn kind(&self) -> CredentialKind {
        match self {
            Self::Login { .. } => CredentialKind::Login,
            Self::Jwt { .. } => CredentialKind::Jwt,
        }
    }
}

struct Jwt {
    header: HeaderValue,
    expires_at: u64,
}

impl Jwt {
    fn parse(token: &str) -> Option<Self> {
        #[derive(Deserialize)]
        struct Claims {
            exp: u64,
        }

        if token.len() > 8_192 {
            return None;
        }
        let parts: Vec<_> = token.split('.').take(4).collect();
        if parts.len() != 3
            || parts.iter().any(|part| {
                part.is_empty()
                    || !part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            })
        {
            return None;
        }
        // Only read expiry to avoid sending a stale token. The server verifies its signature.
        let payload = URL_SAFE_NO_PAD.decode(parts[1]).ok()?;
        let claims: Claims = serde_json::from_slice(&payload).ok()?;
        let mut header = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
        header.set_sensitive(true);
        Some(Self {
            header,
            expires_at: claims.exp,
        })
    }

    fn expired(&self) -> bool {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .is_ok_and(|now| now.as_secs() >= self.expires_at)
    }
}

struct ActiveToken {
    jwt: Jwt,
    kind: CredentialKind,
    revision: u64,
}

struct Session {
    revision: u64,
    token: Option<Arc<ActiveToken>>,
}

impl Session {
    fn reset(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.token = None;
    }
}

fn client() -> Result<&'static Client, Error> {
    CLIENT.as_ref().ok_or(Error::Unavailable)
}

async fn read<T: DeserializeOwned>(response: Response, limit: usize) -> Result<T, Error> {
    let body = crate::net::read_capped(response, limit)
        .await
        .map_err(|_| Error::InvalidResponse)?;
    serde_json::from_slice(&body).map_err(|_| Error::InvalidResponse)
}

async fn stored_credential() -> Result<Option<Credential>, Error> {
    tauri::async_runtime::spawn_blocking(|| {
        let entry = crate::secrets::internal_entry(KEY).map_err(|_| Error::CredentialStore)?;
        match entry.get_secret() {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| Error::CredentialStore),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(Error::CredentialStore),
        }
    })
    .await
    .map_err(|_| Error::CredentialStore)?
}

async fn login(credential: &Login) -> Result<Jwt, Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply {
        token: Option<String>,
        redirect: Option<String>,
        two_auth_type: Option<String>,
    }

    let response = client()?
        .post(LOGIN)
        .header(ACCEPT, "application/json")
        .header(ORIGIN, "https://client-v2.opens.com.br")
        .json(credential)
        .send()
        .await
        .map_err(|_| Error::Unavailable)?;
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err(Error::RateLimited);
    }
    let rejected = matches!(
        status,
        StatusCode::BAD_REQUEST
            | StatusCode::UNAUTHORIZED
            | StatusCode::FORBIDDEN
            | StatusCode::UNPROCESSABLE_ENTITY
    );
    if !status.is_success() && !rejected {
        return Err(Error::Unavailable);
    }
    let reply: Reply = read(response, 32 * 1024).await.map_err(|error| {
        if rejected {
            Error::LoginRejected
        } else {
            error
        }
    })?;
    if reply.redirect.as_deref() == Some("new-password") || reply.two_auth_type.is_some() {
        return Err(Error::TokenRequired);
    }
    if rejected {
        return Err(Error::LoginRejected);
    }
    reply
        .token
        .as_deref()
        .and_then(Jwt::parse)
        .filter(|jwt| !jwt.expired())
        .ok_or(Error::InvalidResponse)
}

async fn token(rejected: Option<&Arc<ActiveToken>>) -> Result<Arc<ActiveToken>, Error> {
    // Concurrent reads after expiry share one login.
    let mut session = SESSION.lock().await;
    if let Some(previous) = rejected {
        if previous.revision != session.revision {
            return Err(Error::SessionExpired);
        }
        if session
            .token
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, previous))
        {
            session.token = None;
        }
        if matches!(previous.kind, CredentialKind::Jwt) {
            return Err(Error::SessionExpired);
        }
    }
    if let Some(active) = session
        .token
        .as_ref()
        .filter(|active| !active.jwt.expired())
    {
        return Ok(active.clone());
    }
    let credential = stored_credential().await?.ok_or(Error::MissingCredential)?;
    let kind = credential.kind();
    let jwt = match &credential {
        Credential::Login { login: credentials } => login(credentials).await?,
        Credential::Jwt { token } => Jwt::parse(token).ok_or(Error::InvalidCredential)?,
    };
    if jwt.expired() {
        return Err(Error::SessionExpired);
    }
    let active = Arc::new(ActiveToken {
        jwt,
        kind,
        revision: session.revision,
    });
    session.token = Some(active.clone());
    Ok(active)
}

async fn send(request: RequestBuilder, token: &ActiveToken) -> Result<Response, Error> {
    request
        .header(ACCEPT, "application/json")
        .header("Client-Id", "yunique-ui")
        .header(AUTHORIZATION, token.jwt.header.clone())
        .send()
        .await
        .map_err(|_| Error::Unavailable)
}

fn access_denied(status: StatusCode) -> bool {
    matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
}

async fn request(
    build: impl Fn(&Client) -> RequestBuilder,
    active: &Arc<ActiveToken>,
) -> Result<Response, Error> {
    let response = request_with_auth(build, active, false).await?;
    if access_denied(response.status()) {
        return Err(Error::SessionExpired);
    }
    Ok(response)
}

async fn request_with_auth(
    build: impl Fn(&Client) -> RequestBuilder,
    active: &Arc<ActiveToken>,
    keep_rejection: bool,
) -> Result<Response, Error> {
    let client = client()?;
    let response = send(build(client), active).await?;
    if !access_denied(response.status()) {
        return Ok(response);
    }
    match token(Some(active)).await {
        Ok(renewed) => {
            drop(response);
            send(build(client), &renewed).await
        }
        Err(error) if keep_rejection => {
            log_dial_error("renovacao_autenticacao", error);
            Ok(response)
        }
        Err(error) => Err(error),
    }
}

fn checked(response: Response) -> Result<Response, Error> {
    match response.status() {
        status if status.is_success() => Ok(response),
        StatusCode::TOO_MANY_REQUESTS => Err(Error::RateLimited),
        status if status.is_client_error() => Err(Error::RequestRejected),
        _ => Err(Error::Unavailable),
    }
}

#[derive(Default, Deserialize)]
struct User {
    id: Option<TextOrNumber>,
    company_id: Option<TextOrNumber>,
    endpoint: Option<TextOrNumber>,
    pause: Option<Value>,
    oncall: Option<Value>,
}

#[derive(Deserialize)]
struct UserReply {
    user: User,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TextOrNumber {
    Text(String),
    Number(u64),
}

impl TextOrNumber {
    fn text(self) -> String {
        match self {
            Self::Text(value) => value,
            Self::Number(value) => value.to_string(),
        }
    }

    fn seconds(self) -> Option<u64> {
        match self {
            Self::Text(value) => value.trim().parse().ok(),
            Self::Number(value) => Some(value),
        }
    }
}

#[derive(Default, Deserialize)]
struct PauseStatus {
    ispaused: Option<Value>,
    pause_name: Option<String>,
    time_today: Option<TextOrNumber>,
    limit: Option<TextOrNumber>,
    #[serde(flatten)]
    fields: serde_json::Map<String, Value>,
}

impl PauseStatus {
    fn started_at(&self) -> Option<i64> {
        // Prefer fields that explicitly identify the active pause, with the record start as a fallback.
        [
            "pause_started_at", "pauseStartedAt", "paused_since", "pausedSince", "paused_at",
            "pausedAt", "pause_start", "pauseStart", "pause_start_at", "pauseStartAt",
            "pause_start_time", "pauseStartTime", "pause_start_date", "pauseStartDate",
            "started_at", "startedAt", "start_at", "startAt", "start_time", "startTime",
            "start_date", "startDate", "start_timestamp", "startTimestamp", "start", "created_at",
            "createdAt",
        ]
        .into_iter()
        .filter_map(|key| self.fields.get(key))
        .find_map(pause_timestamp_ms)
    }
}

fn pause_timestamp_ms(value: &Value) -> Option<i64> {
    let epoch = match value {
        Value::Number(value) => value.as_f64()?,
        Value::String(value) => {
            let value = value.trim();
            if !value.is_ascii() {
                return None;
            }
            if let Some(ms) = crate::whatsapp::gateway::rfc3339_ms(Some(value)) {
                return (ms > 0).then_some(ms);
            }
            value.parse().ok()?
        }
        _ => return None,
    };
    // Epoch values fit the current 10-digit seconds or 13-digit milliseconds format.
    // Short values are durations or identifiers, not a pause start timestamp.
    match epoch {
        value if (1_000_000_000.0..100_000_000_000.0).contains(&value) => Some((value * 1000.0) as i64),
        value if (100_000_000_000.0..10_000_000_000_000.0).contains(&value) => Some(value as i64),
        _ => None,
    }
}

#[derive(Deserialize)]
struct Reason {
    id: TextOrNumber,
    name: String,
}

#[derive(Deserialize)]
struct Reasons {
    pauses: Vec<Reason>,
}

#[derive(Serialize)]
struct PauseReason {
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorState {
    extension: Option<String>,
    paused: bool,
    on_call: bool,
    pause_name: Option<String>,
    pause_started_at: Option<i64>,
    time_today: Option<u64>,
    limit: Option<u64>,
    pauses: Vec<PauseReason>,
}

fn flag(value: &Value) -> bool {
    match value {
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_i64().is_some_and(|value| value != 0),
        Value::String(value) => {
            let value = value.trim();
            !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
        }
        _ => false,
    }
}

fn extension(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"_.-".contains(&ch)))
    .then_some(value)
}

async fn user(auth: &Arc<ActiveToken>) -> Result<User, Error> {
    let response = request(|client| client.get(USER), auth).await?;
    let reply: UserReply = read(checked(response)?, 256 * 1024).await?;
    Ok(reply.user)
}

async fn pause_status(auth: &Arc<ActiveToken>) -> Result<PauseStatus, Error> {
    let response = request(|client| client.get(PAUSE_STATUS), auth).await?;
    if matches!(
        response.status(),
        StatusCode::NO_CONTENT | StatusCode::NOT_FOUND
    ) {
        return Ok(PauseStatus::default());
    }
    let status: Option<PauseStatus> = read(checked(response)?, 64 * 1024).await?;
    Ok(status.unwrap_or_default())
}

async fn pause_reasons(auth: &Arc<ActiveToken>) -> Result<Vec<PauseReason>, Error> {
    let response = request(|client| client.get(PAUSE_REASONS), auth).await?;
    let reply: Reasons = read(checked(response)?, 256 * 1024).await?;
    Ok(reply
        .pauses
        .into_iter()
        .map(|reason| PauseReason {
            id: reason.id.text(),
            name: reason.name,
        })
        .collect())
}

fn settings_window(window: &WebviewWindow) -> Result<(), Error> {
    (cfg!(windows) && window.label() == crate::HUB_LABEL)
        .then_some(())
        .ok_or(Error::Unavailable)
}

fn island_settings(
    window: &WebviewWindow,
    shared: &crate::Shared,
) -> Result<(String, String, bool, PhoneMode), Error> {
    if !cfg!(windows) || window.label() != crate::island::WINDOW_LABEL {
        return Err(Error::Unavailable);
    }
    let settings = shared.settings.lock().map_err(|_| Error::Unavailable)?;
    if !settings.opens_enabled {
        return Err(Error::Disabled);
    }
    Ok((
        settings.opens_extension.clone(),
        settings.opens_tech_channel.clone(),
        settings.opens_auto_answer,
        settings.opens_phone_mode,
    ))
}

fn is_sip_host(host: &str) -> bool {
    host.to_ascii_lowercase()
        .strip_suffix(".sip.opens.com.br")
        .is_some_and(|prefix| {
            prefix.split('.').all(|label| {
                !label.is_empty() && label.len() <= 63 &&
                !label.starts_with('-') && !label.ends_with('-') &&
                label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            })
        })
}

fn sip_server(ws_url: &str, domain: &str) -> Result<(), Error> {
    let url = reqwest::Url::parse(ws_url).map_err(|_| Error::SipInvalidServer)?;
    if url.scheme() == "wss" && url.host_str().is_some_and(is_sip_host) && is_sip_host(domain)
        && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none()
    {
        Ok(())
    } else {
        Err(Error::SipInvalidServer)
    }
}

async fn sip_password(scope: SipScope) -> Result<Option<String>, Error> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::secrets::internal_entry(SIP_KEY).map_err(|_| Error::CredentialStore)?;
        match entry.get_password() {
            Ok(value) => {
                let saved: SipCredential = serde_json::from_str(&value).map_err(|_| Error::CredentialStore)?;
                Ok((saved.scope == scope).then_some(saved.password))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(Error::CredentialStore),
        }
    })
    .await
    .map_err(|_| Error::CredentialStore)?
}

#[tauri::command]
pub async fn opens_sip_has_password(window: WebviewWindow, shared: State<'_, crate::Shared>) -> Result<bool, Error> {
    settings_window(&window)?;
    Ok(sip_password(SipScope::read(&shared)?).await?.is_some())
}

#[tauri::command]
pub async fn opens_sip_set_password(window: WebviewWindow, shared: State<'_, crate::Shared>, password: String) -> Result<(), Error> {
    settings_window(&window)?;
    if password.len() > 1_024 || password.chars().any(char::is_control) {
        return Err(Error::InvalidCredential);
    }
    let value = if password.is_empty() {
        String::new()
    } else {
        let scope = SipScope::read(&shared)?;
        sip_server(&scope.ws_url, &scope.domain)?;
        let value = serde_json::to_string(&SipCredential { scope, password })
            .map_err(|_| Error::InvalidCredential)?;
        if value.len() > 2_560 {
            return Err(Error::InvalidCredential);
        }
        value
    };
    tauri::async_runtime::spawn_blocking(move || crate::secrets::set_internal(SIP_KEY, &value))
        .await
        .map_err(|_| Error::CredentialStore)?
        .map_err(|_| Error::CredentialStore)?;
    let _ = window.emit_to(crate::island::WINDOW_LABEL, "opens-sip-credential-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn opens_sip_config(window: WebviewWindow, shared: State<'_, crate::Shared>) -> Result<SipConfig, Error> {
    let (_, _, _, mode) = island_settings(&window, &shared)?;
    if mode != PhoneMode::Sip {
        return Err(Error::Disabled);
    }
    let scope = SipScope::read(&shared)?;
    let SipScope { extension: extension_override, ws_url, domain } = scope.clone();
    let microphone = shared.settings.lock().map_err(|_| Error::Unavailable)?.opens_sip_microphone;
    sip_server(&ws_url, &domain)?;
    let password = sip_password(scope).await?.ok_or(Error::SipMissingCredential)?;
    let extension = match extension(&extension_override) {
        Some(value) => value.to_owned(),
        None => user(&token(None).await?).await?.endpoint.map(TextOrNumber::text)
            .filter(|value| extension(value).is_some()).ok_or(Error::MissingExtension)?,
    };
    Ok(SipConfig { extension, password, domain, ws_url, microphone })
}

#[tauri::command]
pub async fn opens_credential_kind(window: WebviewWindow) -> Result<Option<CredentialKind>, Error> {
    settings_window(&window)?;
    let _session = SESSION.lock().await;
    Ok(stored_credential()
        .await?
        .map(|credential| credential.kind()))
}

#[tauri::command]
pub async fn opens_set_credential(
    window: WebviewWindow,
    kind: CredentialKind,
    value: String,
    email: Option<String>,
) -> Result<(), Error> {
    settings_window(&window)?;
    if value.is_empty() || value.len() > 2_560 {
        return Err(Error::InvalidCredential);
    }
    let credential = match kind {
        CredentialKind::Login => {
            let mail = email.as_deref().unwrap_or_default().trim();
            if mail.is_empty() || mail.len() > 320 || mail.chars().any(char::is_whitespace) {
                return Err(Error::InvalidCredential);
            }
            Credential::Login {
                login: Login {
                    mail: mail.to_owned(),
                    password: value,
                },
            }
        }
        CredentialKind::Jwt => {
            let value = value.trim();
            let value = value
                .strip_prefix("Bearer ")
                .or_else(|| value.strip_prefix("snep7="))
                .unwrap_or(value)
                .trim();
            let jwt = Jwt::parse(value).ok_or(Error::InvalidCredential)?;
            if jwt.expired() {
                return Err(Error::SessionExpired);
            }
            Credential::Jwt {
                token: value.to_owned(),
            }
        }
    };
    let bytes = serde_json::to_vec(&credential).map_err(|_| Error::InvalidCredential)?;
    // Windows Credential Manager's binary blob limit.
    if bytes.len() > 2_560 {
        return Err(Error::InvalidCredential);
    }
    let mut session = SESSION.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::secrets::internal_entry(KEY).map_err(|_| Error::CredentialStore)?;
        entry.set_secret(&bytes).map_err(|_| Error::CredentialStore)
    })
    .await
    .map_err(|_| Error::CredentialStore)??;
    session.reset();
    drop(session);
    let _ = window.emit_to(crate::island::WINDOW_LABEL, "opens-credential-changed", true);
    calls::sync(window.app_handle(), true);
    Ok(())
}

#[tauri::command]
pub async fn opens_clear_credential(window: WebviewWindow) -> Result<(), Error> {
    settings_window(&window)?;
    let mut session = SESSION.lock().await;
    tauri::async_runtime::spawn_blocking(|| crate::secrets::set_internal(KEY, ""))
        .await
        .map_err(|_| Error::CredentialStore)?
        .map_err(|_| Error::CredentialStore)?;
    session.reset();
    drop(session);
    let _ = window.emit_to(crate::island::WINDOW_LABEL, "opens-credential-changed", false);
    calls::sync(window.app_handle(), true);
    Ok(())
}

#[tauri::command]
pub async fn opens_test_connection(window: WebviewWindow) -> Result<(), Error> {
    settings_window(&window)?;
    user(&token(None).await?).await?;
    Ok(())
}

#[tauri::command]
pub async fn opens_get_state(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
) -> Result<OperatorState, Error> {
    let (override_extension, _, _, _) = island_settings(&window, &shared)?;
    let auth = token(None).await?;
    let (user, status, pauses) =
        tokio::try_join!(user(&auth), pause_status(&auth), pause_reasons(&auth))?;
    let endpoint = user.endpoint.map(TextOrNumber::text);
    let extension = extension(&override_extension)
        .or_else(|| endpoint.as_deref().and_then(extension))
        .map(str::to_owned);
    let paused = status.ispaused.as_ref().or(user.pause.as_ref()).is_some_and(flag);
    let pause_started_at = if paused { status.started_at() } else { None };
    Ok(OperatorState {
        extension,
        paused,
        on_call: user.oncall.as_ref().is_some_and(flag),
        pause_name: status.pause_name,
        pause_started_at,
        time_today: status.time_today.and_then(TextOrNumber::seconds),
        limit: status.limit.and_then(TextOrNumber::seconds),
        pauses,
    })
}

#[tauri::command]
pub async fn opens_set_pause(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    pause_name: String,
    already_paused: bool,
) -> Result<(), Error> {
    island_settings(&window, &shared)?;
    if pause_name.trim().is_empty()
        || pause_name.len() > 512
        || pause_name.chars().any(char::is_control)
    {
        return Err(Error::InvalidPause);
    }
    let url = if already_paused { CHANGE_PAUSE } else { PAUSE };
    let auth = token(None).await?;
    checked(
        request(
            |client| client.put(url).json(&json!({ "pause": pause_name })),
            &auth,
        )
        .await?,
    )?;
    Ok(())
}

#[tauri::command]
pub async fn opens_unpause(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
) -> Result<(), Error> {
    island_settings(&window, &shared)?;
    let auth = token(None).await?;
    checked(
        request(
            |client| client.put(STATE).json(&json!({ "state": "enabled" })),
            &auth,
        )
        .await?,
    )?;
    checked(request(|client| client.put(UNPAUSE), &auth).await?)?;
    Ok(())
}

fn log_dial_error(stage: &str, error: Error) -> Error {
    crate::log::line(format!(
        "[opens-discagem rust] falha fase={stage} motivo={error:?}"
    ));
    error
}

#[tauri::command]
pub async fn opens_dial(
    app: AppHandle,
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    to: String,
    from_override: Option<String>,
    phone_mode: PhoneMode,
) -> Result<Option<String>, Error> {
    crate::log::line(format!(
        "[opens-discagem rust] fase=validacao modo={phone_mode:?}"
    ));
    let (saved_extension, tech_channel, auto_answer, mode) = island_settings(&window, &shared)
        .map_err(|error| log_dial_error("configuracao", error))?;
    if mode != phone_mode {
        return Err(log_dial_error("modo", Error::CallChanged));
    }
    if mode == PhoneMode::Sip {
        let microphone_allowed = shared.settings.lock()
            .map_err(|_| log_dial_error("configuracao", Error::Unavailable))?
            .opens_sip_microphone;
        if !microphone_allowed {
            return Err(log_dial_error("microfone", Error::SipMicrophoneConsent));
        }
        let registered = from_override.as_deref()
            .and_then(extension)
            .ok_or_else(|| log_dial_error("ramal", Error::MissingExtension))?;
        if extension(&saved_extension).is_some_and(|configured| registered != configured) {
            return Err(log_dial_error("ramal", Error::CallChanged));
        }
    }
    let (to, explicit_tech) = if let Some(number) = to.trim().strip_prefix("PJSIP/") {
        (number, Some("PJSIP"))
    } else if let Some(number) = to.trim().strip_prefix("SIP/") {
        (number, Some("SIP"))
    } else {
        (to.as_str(), None)
    };
    let digits: String = to
        .bytes()
        .filter(u8::is_ascii_digit)
        .take(21)
        .map(char::from)
        .collect();
    if !(3..=20).contains(&digits.len()) {
        return Err(log_dial_error("numero", Error::InvalidNumber));
    }
    let auth = token(None)
        .await
        .map_err(|error| log_dial_error("autenticacao", error))?;
    let from = if let Some(from) = from_override
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        extension(from)
            .ok_or_else(|| log_dial_error("ramal", Error::MissingExtension))?
            .to_owned()
    } else if let Some(from) = extension(&saved_extension) {
        from.to_owned()
    } else {
        user(&auth)
            .await
            .map_err(|error| log_dial_error("perfil", error))?
            .endpoint
            .map(TextOrNumber::text)
            .filter(|value| extension(value).is_some())
            .ok_or_else(|| log_dial_error("ramal", Error::MissingExtension))?
    };
    let mut params = vec![("from", from.as_str()), ("to", digits.as_str())];
    let configured_tech = (mode == PhoneMode::Webphone
        && matches!(tech_channel.as_str(), "SIP" | "PJSIP"))
    .then_some(tech_channel.as_str());
    let tech = explicit_tech.or(configured_tech);
    if let Some(tech) = tech {
        params.push(("tech_channel", tech));
    }
    crate::log::line(format!(
        "[opens-discagem rust] fase=click_to_call resultado=enviando tech_channel={}",
        tech.unwrap_or("omitido")
    ));
    let response = request_with_auth(
        |client| {
            client
                .get(CALL)
                .header(CONTENT_TYPE, "application/json")
                .header(ORIGIN, "https://manager.opens.com.br")
                .query(&params)
        },
        &auth,
        true,
    )
    .await
    .map_err(|error| match log_dial_error("click_to_call", error) {
        Error::Unavailable => Error::DialUnconfirmed,
        error => error,
    })?;
    let status = response.status();
    crate::log::line(format!(
        "[opens-discagem rust] fase=resposta_http status={}", status.as_u16()
    ));
    let body = crate::net::read_capped(response, 32 * 1024)
        .await
        .unwrap_or_else(|_| {
            crate::log::line("[opens-discagem rust] falha fase=resposta_http motivo=leitura_do_corpo");
            Vec::new()
        });
    let channel = dial_channel(status, &body).map_err(|error| log_dial_error("resposta_http", error))?;
    crate::log::line("[opens-discagem rust] fase=click_to_call resultado=aceito");
    if mode == PhoneMode::Sip {
        // The island owns the RTC session. Never start a browser callback probe.
        return Ok(Some(channel));
    }
    Ok(calls::originated(&app, digits, from, channel, auto_answer))
}

fn dial_channel(status: StatusCode, body: &[u8]) -> Result<String, Error> {
    let reply = serde_json::from_slice::<Value>(body).ok();
    let rejected = reply.as_ref().is_some_and(|reply| {
        reply.get("success").and_then(Value::as_bool) == Some(false)
            || reply.get("error").is_some_and(flag)
            || reply
                .get("error")
                .is_some_and(|value| value.is_object() || value.is_array())
            || matches!(
                reply.get("status").and_then(Value::as_str),
                Some("error" | "failed")
            )
    });
    if status.is_success() && !rejected {
        if let Some(channel) = reply
            .as_ref()
            .and_then(|value| value.get("channel"))
            .and_then(Value::as_str)
            .filter(|channel| {
                !channel.trim().is_empty()
                    && channel.len() <= 120
                    && !channel.chars().any(char::is_control)
            })
        {
            return Ok(channel.to_owned());
        }
    }
    Err(Error::DialHttp {
        status: status.as_u16(),
        unconfirmed: status.is_success() && !rejected,
    })
}

pub fn sync_calls(app: &AppHandle) {
    calls::sync(app, false);
}

pub fn set_paused(app: &AppHandle, paused: bool) {
    calls::set_paused(app, paused);
}

pub fn shutdown(app: &AppHandle) {
    calls::shutdown(app);
}

#[tauri::command]
pub fn opens_call_state(
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
) -> Option<calls::Call> {
    island_settings(&window, &shared).ok()?;
    calls::snapshot()
}

#[tauri::command]
pub async fn opens_call_action(
    app: AppHandle,
    window: WebviewWindow,
    shared: State<'_, crate::Shared>,
    action: calls::Action,
    call_id: Option<String>,
) -> Result<(), Error> {
    let (_, _, _, mode) = island_settings(&window, &shared)?;
    if mode != PhoneMode::Webphone {
        return Err(Error::CallControl);
    }
    calls::act(app, action, call_id).await
}

#[tauri::command]
pub async fn opens_allow_notifications(app: AppHandle, window: WebviewWindow) -> Result<(), Error> {
    settings_window(&window)?;
    let _ = crate::discord::discord_request_access(app.clone()).await;
    calls::sync(&app, true);
    Ok(())
}
