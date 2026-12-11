//! Discord's documented local RPC. Keep an authenticated pipe open because Discord
//! restores its previous voice settings when the controlling application disconnects.

use std::io;
use std::os::windows::io::AsRawHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::time::timeout;
use windows::Win32::{Foundation::HANDLE, System::Pipes::GetNamedPipeServerProcessId};

use super::VoiceAction;

const CREDENTIAL: &str = "discord-rpc-credential";
const TOKEN_URL: &str = "https://discord.com/api/oauth2/token";
const SCOPES: [&str; 3] = ["rpc", "rpc.voice.read", "rpc.voice.write"];
const DISCORD_EXES: [&str; 3] = ["Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"];
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(120);
const TOKEN_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const VOICE_EVENT: &str = "VOICE_SETTINGS_UPDATE";
const ISLAND_EVENT: &str = "discord-voice-rpc";

const HANDSHAKE: u32 = 0;
const FRAME: u32 = 1;
const CLOSE: u32 = 2;
const PING: u32 = 3;
const PONG: u32 = 4;

static SETTINGS_OPERATION: Mutex<()> = Mutex::const_new(());
static SESSION: Mutex<Option<Session>> = Mutex::const_new(None);

#[derive(Clone, Copy, Eq, PartialEq, Serialize)]
pub(super) struct VoiceSettings {
    pub muted: bool,
    pub deafened: bool,
}

impl VoiceSettings {
    fn from_payload(data: &Value) -> Option<Self> {
        Some(Self {
            muted: data["mute"].as_bool()?,
            deafened: data["deaf"].as_bool()?,
        })
    }
}

pub(super) enum VoiceOutcome {
    Applied(VoiceSettings),
    Unavailable,
    Uncertain,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcStatus {
    configured: bool,
    client_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Credentials {
    client_id: String,
    client_secret: String,
    access_token: String,
    refresh_token: String,
    expires_at: u64,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
}

impl Credentials {
    fn update(&mut self, token: TokenResponse) -> Result<(), &'static str> {
        if token.access_token.is_empty() || token.refresh_token.is_empty() || token.expires_in == 0 {
            return Err("authorization_denied");
        }
        self.access_token = token.access_token;
        self.refresh_token = token.refresh_token;
        self.expires_at = unix_time().saturating_add(token.expires_in);
        Ok(())
    }
}

fn unix_time() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

async fn saved_credentials() -> Option<Credentials> {
    tauri::async_runtime::spawn_blocking(|| {
        let confidential = crate::secrets::get_internal(CREDENTIAL)?;
        serde_json::from_str(&confidential).ok()
    })
    .await
    .ok()
    .flatten()
}

async fn save_credentials(credentials: &Credentials) -> Result<(), String> {
    let confidential = serde_json::to_string(credentials).map_err(|_| "storage_failed")?;
    tauri::async_runtime::spawn_blocking(move || crate::secrets::set_internal(CREDENTIAL, &confidential))
        .await
        .map_err(|_| "storage_failed")?
        .map_err(|_| "storage_failed".into())
}

async fn request_token(
    credentials: &Credentials,
    grant: &str,
    field: &str,
    value: &str,
) -> Result<TokenResponse, &'static str> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TOKEN_TIMEOUT)
        .build()
        .map_err(|_| "unavailable")?;
    let response = client
        .post(TOKEN_URL)
        .basic_auth(&credentials.client_id, Some(&credentials.client_secret))
        .form(&[("grant_type", grant), (field, value)])
        .send()
        .await
        .map_err(|_| "unavailable")?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("invalid_credentials");
    }
    if !response.status().is_success() {
        return Err("authorization_denied");
    }
    response.json().await.map_err(|_| "authorization_denied")
}

enum RpcError {
    Closed,
    AuthClosed,
    TimedOut,
    Rejected,
    Unauthorized,
    InvalidReply,
}

impl RpcError {
    fn ends_session(&self) -> bool {
        matches!(self, Self::Closed | Self::AuthClosed | Self::Unauthorized)
    }
}

enum VoiceEvent {
    Updated(VoiceSettings),
    ReadRequired,
}

struct Pipe {
    stream: NamedPipeClient,
    received: Vec<u8>,
    next_nonce: u64,
    voice_event: Option<VoiceEvent>,
}

impl Pipe {
    async fn open(client_id: &str) -> Result<Self, String> {
        // SECURITY_IDENTIFICATION lets the server identify the current user without
        // allowing it to impersonate the caller, even before we verify the server PID.
        const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
        let mut options = ClientOptions::new();
        options.security_qos_flags(SECURITY_IDENTIFICATION);
        for index in 0..10 {
            let Ok(stream) = options.open(format!(r"\\?\pipe\discord-ipc-{index}")) else { continue };
            let mut pid = 0;
            let server = unsafe { GetNamedPipeServerProcessId(HANDLE(stream.as_raw_handle()), &mut pid) };
            if server.is_err() || pid == 0 || !crate::platform::process_has_image(pid, &DISCORD_EXES) {
                continue;
            }
            let mut pipe = Self {
                stream,
                received: Vec::new(),
                next_nonce: 0,
                voice_event: None,
            };
            if pipe.send(HANDSHAKE, &json!({"v": 1, "client_id": client_id})).await.is_err() {
                continue;
            }
            let ready = timeout(REQUEST_TIMEOUT, pipe.next_json())
                .await
                .ok()
                .and_then(Result::ok)
                .is_some_and(|data| data["cmd"] == "DISPATCH" && data["evt"] == "READY");
            if ready {
                return Ok(pipe);
            }
        }
        Err("unavailable".into())
    }

    async fn send(&mut self, opcode: u32, data: &Value) -> Result<(), RpcError> {
        let payload = serde_json::to_vec(data).map_err(|_| RpcError::InvalidReply)?;
        self.write_frame(opcode, &payload).await
    }

    async fn write_frame(&mut self, opcode: u32, payload: &[u8]) -> Result<(), RpcError> {
        let mut message = Vec::with_capacity(8 + payload.len());
        message.extend_from_slice(&opcode.to_le_bytes());
        message.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        message.extend_from_slice(payload);
        // A cancelled write may have sent a prefix of the frame. Close this pipe.
        timeout(REQUEST_TIMEOUT, self.stream.write_all(&message))
            .await
            .map_err(|_| RpcError::Closed)?
            .map_err(|_| RpcError::Closed)
    }

    async fn next_frame(&mut self) -> io::Result<(u32, Vec<u8>)> {
        loop {
            if self.received.len() >= 8 {
                let opcode = u32::from_le_bytes(self.received[..4].try_into().unwrap());
                let length = u32::from_le_bytes(self.received[4..8].try_into().unwrap()) as usize;
                if length > MAX_FRAME_BYTES {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if self.received.len() >= 8 + length {
                    let payload = self.received[8..8 + length].to_vec();
                    self.received.drain(..8 + length);
                    return Ok((opcode, payload));
                }
            }
            // read_buf is cancellation-safe. The accumulator survives both a request
            // timeout and a select! branch switching from pipe input to an island action.
            if self.stream.read_buf(&mut self.received).await? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
        }
    }

    async fn accept_frame(&mut self, frame: (u32, Vec<u8>)) -> Result<Option<Value>, RpcError> {
        let (opcode, payload) = frame;
        match opcode {
            FRAME => serde_json::from_slice(&payload).map(Some).map_err(|_| RpcError::Closed),
            PING => {
                self.write_frame(PONG, &payload).await?;
                Ok(None)
            }
            PONG => Ok(None),
            CLOSE if serde_json::from_slice::<Value>(&payload).ok().is_some_and(|close| {
                matches!(close["code"].as_u64(), Some(4006) | Some(4009))
            }) => Err(RpcError::AuthClosed),
            _ => Err(RpcError::Closed),
        }
    }

    async fn next_json(&mut self) -> Result<Value, RpcError> {
        loop {
            let frame = self.next_frame().await.map_err(|_| RpcError::Closed)?;
            if let Some(payload) = self.accept_frame(frame).await? {
                return Ok(payload);
            }
        }
    }

    fn collect_voice_event(&mut self, data: &Value) {
        if data["cmd"] == "DISPATCH" && data["evt"] == VOICE_EVENT {
            let event = VoiceSettings::from_payload(&data["data"])
                .map_or(VoiceEvent::ReadRequired, VoiceEvent::Updated);
            self.voice_event = Some(event);
        }
    }

    fn confirmed_voice_settings(&mut self, data: &Value) -> Option<VoiceSettings> {
        let settings = VoiceSettings::from_payload(data)?;
        if self.voice_event.is_some() {
            self.voice_event = Some(VoiceEvent::Updated(settings));
        }
        Some(settings)
    }

    async fn call(
        &mut self,
        command: &str,
        args: Value,
        event: Option<&str>,
        response_timeout: Duration,
    ) -> Result<Value, RpcError> {
        self.next_nonce += 1;
        let nonce = self.next_nonce.to_string();
        let mut request = json!({"cmd": command, "nonce": nonce, "args": args});
        if let Some(event) = event {
            request["evt"] = json!(event);
        }
        self.send(FRAME, &request).await?;
        // Bound the complete response, including any intervening event frames.
        // Do not cancel a write to answer a server ping: a dropped partial PONG
        // would leave the connection unusable.
        let deadline = tokio::time::Instant::now() + response_timeout;
        loop {
            let frame = tokio::time::timeout_at(deadline, self.next_frame())
                .await
                .map_err(|_| RpcError::TimedOut)?
                .map_err(|_| RpcError::Closed)?;
            let Some(mut reply) = self.accept_frame(frame).await? else { continue };
            if reply["nonce"].as_str() != Some(nonce.as_str()) {
                self.collect_voice_event(&reply);
                continue;
            }
            if reply["evt"] == "ERROR" {
                if matches!(reply["data"]["code"].as_u64(), Some(4006) | Some(4009)) {
                    return Err(RpcError::Unauthorized);
                }
                return Err(RpcError::Rejected);
            }
            if reply["cmd"] != command {
                return Err(RpcError::InvalidReply);
            }
            return Ok(reply["data"].take());
        }
    }

    async fn authenticate(&mut self, credentials: &Credentials) -> Result<(), RpcError> {
        let data = self
            .call("AUTHENTICATE", json!({"access_token": credentials.access_token}), None, REQUEST_TIMEOUT)
            .await?;
        let scopes = data["scopes"].as_array().ok_or(RpcError::InvalidReply)?;
        if data["application"]["id"].as_str() != Some(credentials.client_id.as_str())
            || !SCOPES.iter().all(|scope| scopes.iter().any(|value| value.as_str() == Some(*scope)))
        {
            return Err(RpcError::Rejected);
        }
        Ok(())
    }

    async fn subscribe(&mut self) -> Result<(), RpcError> {
        self.call("SUBSCRIBE", json!({}), Some(VOICE_EVENT), REQUEST_TIMEOUT).await?;
        Ok(())
    }

    async fn get_voice_settings(&mut self) -> Result<VoiceSettings, RpcError> {
        let reply = self.call("GET_VOICE_SETTINGS", json!({}), None, REQUEST_TIMEOUT).await?;
        self.confirmed_voice_settings(&reply).ok_or(RpcError::InvalidReply)
    }

    async fn change_voice_settings(&mut self, action: VoiceAction) -> (VoiceOutcome, bool) {
        let current = match self.get_voice_settings().await {
            Ok(current) => current,
            Err(error) => return (VoiceOutcome::Unavailable, error.ends_session()),
        };
        let (field, target) = match action {
            VoiceAction::Mute => ("mute", !current.muted),
            VoiceAction::Deafen => ("deaf", !current.deafened),
            VoiceAction::Disconnect => return (VoiceOutcome::Unavailable, false),
        };
        let mut args = json!({});
        args[field] = json!(target);
        match self.call("SET_VOICE_SETTINGS", args, None, REQUEST_TIMEOUT).await {
            Ok(reply) => {
                let state = match self.confirmed_voice_settings(&reply) {
                    Some(state) => state,
                    None => match self.get_voice_settings().await {
                        Ok(state) => state,
                        Err(error) => return (VoiceOutcome::Uncertain, error.ends_session()),
                    },
                };
                let applied = match action {
                    VoiceAction::Mute => state.muted == target,
                    VoiceAction::Deafen => state.deafened == target,
                    VoiceAction::Disconnect => false,
                };
                if applied {
                    (VoiceOutcome::Applied(state), false)
                } else {
                    (VoiceOutcome::Uncertain, false)
                }
            }
            Err(RpcError::Rejected) => (VoiceOutcome::Unavailable, false),
            Err(RpcError::Unauthorized) => (VoiceOutcome::Unavailable, true),
            Err(error) => (VoiceOutcome::Uncertain, error.ends_session()),
        }
    }
}

enum Request {
    Read(oneshot::Sender<Option<VoiceSettings>>),
    Change(VoiceAction, oneshot::Sender<VoiceOutcome>),
}

struct Session {
    requests: mpsc::Sender<Request>,
    task: tokio::task::JoinHandle<()>,
}

impl Session {
    fn start(app: &AppHandle, pipe: Pipe) -> Self {
        let (requests, inbox) = mpsc::channel(1);
        let task = tokio::spawn(run(app.clone(), pipe, inbox));
        Self { requests, task }
    }

    async fn close(self) {
        self.task.abort();
        let _ = self.task.await;
    }
}

fn emit_voice_settings(app: &AppHandle, state: Option<VoiceSettings>) {
    let _ = app.emit_to(crate::island::WINDOW_LABEL, ISLAND_EVENT, state);
}

async fn run(app: AppHandle, mut pipe: Pipe, mut inbox: mpsc::Receiver<Request>) {
    let mut last_state = None;
    loop {
        let closed = tokio::select! {
            frame = pipe.next_frame() => {
                let Ok(frame) = frame else { break };
                match pipe.accept_frame(frame).await {
                    Ok(Some(payload)) => pipe.collect_voice_event(&payload),
                    Ok(None) => (),
                    Err(_) => break,
                }
                false
            }
            request = inbox.recv() => {
                match request {
                    Some(Request::Read(reply)) => {
                        let result = pipe.get_voice_settings().await;
                        let closed = result.as_ref().is_err_and(RpcError::ends_session);
                        let state = result.ok();
                        if state.is_some() {
                            last_state = state;
                        }
                        let _ = reply.send(state);
                        closed
                    }
                    Some(Request::Change(action, reply)) => {
                        let (outcome, closed) = pipe.change_voice_settings(action).await;
                        if let VoiceOutcome::Applied(state) = &outcome {
                            last_state = Some(*state);
                        }
                        let _ = reply.send(outcome);
                        closed
                    }
                    None => break,
                }
            }
        };
        if closed {
            break;
        }
        if let Some(event) = pipe.voice_event.take() {
            let state = match event {
                VoiceEvent::Updated(state) => Some(state),
                VoiceEvent::ReadRequired => {
                    // Some Discord clients omit mute/deaf in the event. Read once in
                    // response to the event and coalesce updates received during that read.
                    let result = pipe.get_voice_settings().await;
                    if result.as_ref().is_err_and(RpcError::ends_session) {
                        break;
                    }
                    let latest = pipe.voice_event.take();
                    match latest {
                        Some(VoiceEvent::Updated(state)) => Some(state),
                        _ => result.ok(),
                    }
                }
            };
            if state.is_some() && state != last_state {
                last_state = state;
                emit_voice_settings(&app, state);
            }
        }
    }
    drop(inbox);
    drop(pipe);
    emit_voice_settings(&app, None);
}

async fn authenticate_saved() -> Option<Pipe> {
    let mut credentials = saved_credentials().await?;
    let mut pipe = Pipe::open(&credentials.client_id).await.ok()?;
    if credentials.expires_at > unix_time().saturating_add(30) {
        match pipe.authenticate(&credentials).await {
            Ok(()) => {
                pipe.subscribe().await.ok()?;
                return Some(pipe);
            }
            Err(RpcError::AuthClosed | RpcError::Unauthorized) => {
                drop(pipe);
                pipe = Pipe::open(&credentials.client_id).await.ok()?;
            }
            Err(_) => return None,
        }
    }
    let response = request_token(&credentials, "refresh_token", "refresh_token", &credentials.refresh_token).await.ok()?;
    credentials.update(response).ok()?;
    save_credentials(&credentials).await.ok()?;
    pipe.authenticate(&credentials).await.ok()?;
    pipe.subscribe().await.ok()?;
    Some(pipe)
}

async fn session<'a>(app: &AppHandle, active: &'a mut Option<Session>) -> Option<&'a Session> {
    if active.as_ref().is_none_or(|session| session.requests.is_closed()) {
        if let Some(previous) = active.take() {
            let _ = previous.task.await;
        }
        *active = Some(Session::start(app, authenticate_saved().await?));
    }
    active.as_ref()
}

pub(super) async fn voice_state(app: &AppHandle) -> Option<VoiceSettings> {
    let mut active = SESSION.lock().await;
    let session = session(app, &mut active).await?;
    let (reply, result) = oneshot::channel();
    session.requests.send(Request::Read(reply)).await.ok()?;
    result.await.ok().flatten()
}

pub(super) async fn voice_action(app: &AppHandle, action: VoiceAction) -> VoiceOutcome {
    if matches!(action, VoiceAction::Disconnect) {
        return VoiceOutcome::Unavailable;
    }
    let mut active = SESSION.lock().await;
    let Some(session) = session(app, &mut active).await else { return VoiceOutcome::Unavailable };
    let (reply, result) = oneshot::channel();
    if session.requests.send(Request::Change(action, reply)).await.is_err() {
        return VoiceOutcome::Unavailable;
    }
    result.await.unwrap_or(VoiceOutcome::Uncertain)
}

fn settings_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != crate::HUB_LABEL {
        return Err("settings_only".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn discord_rpc_status(window: WebviewWindow) -> Result<RpcStatus, String> {
    settings_only(&window)?;
    let client_id = saved_credentials().await.map(|credentials| credentials.client_id);
    Ok(RpcStatus { configured: client_id.is_some(), client_id })
}

#[tauri::command]
pub async fn discord_rpc_connect(
    window: WebviewWindow,
    client_id: String,
    client_secret: String,
) -> Result<RpcStatus, String> {
    settings_only(&window)?;
    let client_id = client_id.trim();
    let client_secret = client_secret.trim();
    if client_id.is_empty() || client_id.len() > 20 || !client_id.bytes().all(|byte| byte.is_ascii_digit())
        || client_secret.is_empty() || client_secret.len() > 256 || !client_secret.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err("invalid_credentials".into());
    }

    let _settings_operation = SETTINGS_OPERATION.lock().await;
    let mut pipe = Pipe::open(client_id).await?;
    let data = pipe
        .call("AUTHORIZE", json!({"client_id": client_id, "scopes": SCOPES}), None, AUTHORIZATION_TIMEOUT)
        .await
        .map_err(|error| match error {
            RpcError::TimedOut => "authorization_timeout",
            RpcError::Rejected | RpcError::AuthClosed | RpcError::Unauthorized => "authorization_denied",
            _ => "unavailable",
        })?;
    let code = data["code"].as_str().filter(|code| !code.is_empty())
        .ok_or("authorization_denied")?;
    let mut credentials = Credentials {
        client_id: client_id.into(),
        client_secret: client_secret.into(),
        access_token: String::new(),
        refresh_token: String::new(),
        expires_at: 0,
    };
    // IPC returns the code directly and AUTHORIZE supplies no redirect URI.
    let token = request_token(&credentials, "authorization_code", "code", code).await?;
    credentials.update(token)?;
    pipe.authenticate(&credentials).await.map_err(|_| "not_approved")?;
    pipe.subscribe().await.map_err(|_| "not_approved")?;
    let initial_state = pipe.get_voice_settings().await.map_err(|_| "not_approved")?;

    let mut active = SESSION.lock().await;
    save_credentials(&credentials).await?;
    if let Some(previous) = active.take() {
        previous.close().await;
    }
    *active = Some(Session::start(window.app_handle(), pipe));
    emit_voice_settings(window.app_handle(), Some(initial_state));
    Ok(RpcStatus { configured: true, client_id: Some(credentials.client_id) })
}

#[tauri::command]
pub async fn discord_rpc_disconnect(window: WebviewWindow) -> Result<(), String> {
    settings_only(&window)?;
    let _settings_operation = SETTINGS_OPERATION.lock().await;
    let mut active = SESSION.lock().await;
    tauri::async_runtime::spawn_blocking(|| crate::secrets::set_internal(CREDENTIAL, ""))
        .await
        .map_err(|_| "storage_failed")?
        .map_err(|_| "storage_failed")?;
    if let Some(previous) = active.take() {
        previous.close().await;
    }
    drop(active);
    emit_voice_settings(window.app_handle(), None);
    Ok(())
}
