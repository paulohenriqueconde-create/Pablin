//! Google desktop OAuth. Tokens are kept in Rust and in the system credential store.

use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use miniz_oxide::{deflate::compress_to_vec, inflate::decompress_to_vec_with_limit};
use reqwest::{Client, Url};
use ring::rand::SecureRandom as _;
use ring::{digest, rand};
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Mutex};

use crate::oauth_loopback;

const KEY: &str = "google-oauth-session";
const AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN: &str = "https://oauth2.googleapis.com/token";
const USERINFO: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const SCOPES: &str = "openid email profile https://www.googleapis.com/auth/drive.file";
const MAX_RESPONSE: usize = 32 * 1024;
const REFRESH_MARGIN: u64 = 30;

static AUTH: Mutex<Auth> = Mutex::const_new(Auth {
    session: None,
    pending: None,
});

struct Auth {
    session: Option<Credential>,
    pending: Option<PendingLogin>,
}

struct PendingLogin {
    ticket: Weak<()>,
    cancel: oneshot::Sender<()>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Profile {
    email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    picture: Option<String>,
}

#[derive(Serialize)]
pub struct SessionStatus {
    authenticated: bool,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    profile: Option<Profile>,
}

impl SessionStatus {
    fn from_profile(profile: Option<Profile>) -> Self {
        Self {
            authenticated: profile.is_some(),
            profile,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Credential {
    client_id: String,
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    profile: Profile,
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
    scope: Option<String>,
}

struct Config {
    client_id: String,
    client_secret: Option<String>,
}

impl Config {
    fn load() -> AuthResult<Self> {
        let client_id = var("GOOGLE_CLIENT_ID")
            .or_else(|| {
                option_env!("GOOGLE_CLIENT_ID")
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            })
            .ok_or(Error::MissingClientId)?;
        let client_secret = var("GOOGLE_CLIENT_SECRET");
        Ok(Self {
            client_id,
            client_secret,
        })
    }

    fn form<'a>(
        &'a self,
        mut fields: Vec<(&'static str, &'a str)>,
    ) -> Vec<(&'static str, &'a str)> {
        fields.push(("client_id", &self.client_id));
        if let Some(secret) = self.client_secret.as_deref() {
            fields.push(("client_secret", secret));
        }
        fields
    }
}

fn var(name: &str) -> Option<String> {
    let value = std::env::var(name).ok()?;
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

#[derive(Debug, PartialEq, Eq)]
enum Error {
    MissingClientId,
    LoginPending,
    Cancelled,
    Listener,
    Timeout,
    Random,
    Network,
    InvalidClient,
    InvalidGrant,
    Token,
    MissingRefresh,
    DrivePermission,
    Profile,
    Storage,
}

type AuthResult<T> = Result<T, Error>;

impl Error {
    fn message(&self) -> &'static str {
        match self {
            Self::MissingClientId => "Defina GOOGLE_CLIENT_ID para conectar a conta Google.",
            Self::LoginPending => "Já existe uma conexão com o Google em andamento.",
            Self::Cancelled => "A autorização do Google foi cancelada.",
            Self::Listener => "Não foi possível receber o retorno local do Google.",
            Self::Timeout => "O tempo para autorizar o Pablin no Google expirou. Tente novamente.",
            Self::Random => "Não foi possível iniciar uma conexão segura com o Google.",
            Self::Network => "Não foi possível comunicar com o Google. Tente novamente.",
            Self::InvalidClient => "O Google rejeitou a credencial OAuth. Confira GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.",
            Self::InvalidGrant => "O Google recusou a autorização. Conecte a conta novamente.",
            Self::Token => "O Google não confirmou a autorização.",
            Self::MissingRefresh => "O Google não autorizou manter a sessão. Conecte a conta novamente.",
            Self::DrivePermission => "Autorize o acesso solicitado ao Google Drive para concluir a conexão.",
            Self::Profile => "Não foi possível obter o perfil da conta Google.",
            Self::Storage => "Não foi possível acessar a sessão Google no Gerenciador de Credenciais do Windows.",
        }
    }
}

fn report<T>(operation: &str, result: AuthResult<T>) -> Result<T, String> {
    result.map_err(|error| {
        crate::log::line(&format!(
            "[google-auth] operacao={operation} erro={error:?}"
        ));
        error.message().to_owned()
    })
}

fn nonce() -> AuthResult<String> {
    let mut bytes = [0; 32];
    rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Error::Random)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()).as_ref())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn authorization_url(
    config: &Config,
    redirect_uri: &str,
    state: &str,
    verifier: &str,
) -> AuthResult<Url> {
    Url::parse_with_params(
        AUTHORIZE,
        [
            ("client_id", config.client_id.as_str()),
            ("redirect_uri", redirect_uri),
            ("response_type", "code"),
            ("scope", SCOPES),
            ("state", state),
            ("code_challenge", &challenge(verifier)),
            ("code_challenge_method", "S256"),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ],
    )
    .map_err(|_| Error::InvalidClient)
}

fn http() -> AuthResult<Client> {
    Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Error::Network)
}

async fn request_token(client: &Client, form: &[(&str, &str)]) -> AuthResult<Token> {
    let response = client
        .post(TOKEN)
        .form(form)
        .send()
        .await
        .map_err(|_| Error::Network)?;
    let status = response.status();
    let body = crate::net::read_capped(response, MAX_RESPONSE)
        .await
        .map_err(|_| Error::Network)?;
    if !status.is_success() {
        let error: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        return Err(
            match error.get("error").and_then(serde_json::Value::as_str) {
                Some("invalid_client" | "unauthorized_client") => Error::InvalidClient,
                Some("invalid_grant") => Error::InvalidGrant,
                _ if status.is_server_error() || status.as_u16() == 429 => Error::Network,
                _ => Error::Token,
            },
        );
    }
    let token: Token = serde_json::from_slice(&body).map_err(|_| Error::Token)?;
    if token.access_token.is_empty() || token.expires_in == 0 {
        return Err(Error::Token);
    }
    Ok(token)
}

async fn get_profile(client: &Client, access_token: &str) -> AuthResult<Profile> {
    let response = client
        .get(USERINFO)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| Error::Network)?;
    if !response.status().is_success() {
        return Err(Error::Profile);
    }
    let body = crate::net::read_capped(response, MAX_RESPONSE)
        .await
        .map_err(|_| Error::Profile)?;
    let profile: Profile = serde_json::from_slice(&body).map_err(|_| Error::Profile)?;
    if profile.email.trim().is_empty() {
        return Err(Error::Profile);
    }
    Ok(profile)
}

async fn load_saved() -> AuthResult<Option<Credential>> {
    tauri::async_runtime::spawn_blocking(|| {
        let entry = crate::secrets::internal_entry(KEY).map_err(|_| Error::Storage)?;
        let bytes = match entry.get_secret() {
            Ok(bytes) => bytes,
            Err(keyring::Error::NoEntry) => return Ok(None),
            Err(_) => return Err(Error::Storage),
        };
        let bytes =
            decompress_to_vec_with_limit(&bytes, MAX_RESPONSE).map_err(|_| Error::Storage)?;
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| Error::Storage)
    })
    .await
    .map_err(|_| Error::Storage)?
}

async fn save(credential: &Credential) -> AuthResult<()> {
    let bytes = serde_json::to_vec(credential).map_err(|_| Error::Storage)?;
    if bytes.len() > MAX_RESPONSE {
        return Err(Error::Storage);
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Keep the entire session in one credential within the Windows blob size limit.
        let bytes = compress_to_vec(&bytes, 6);
        crate::secrets::internal_entry(KEY)
            .map_err(|_| Error::Storage)?
            .set_secret(&bytes)
            .map_err(|_| Error::Storage)
    })
    .await
    .map_err(|_| Error::Storage)?
}

async fn remove_saved() -> AuthResult<()> {
    tauri::async_runtime::spawn_blocking(|| crate::secrets::set_internal(KEY, ""))
        .await
        .map_err(|_| Error::Storage)?
        .map_err(|_| Error::Storage)
}

async fn exchange(
    config: Config,
    redirect_uri: &str,
    verifier: &str,
    code: &str,
) -> AuthResult<Credential> {
    let client = http()?;
    let form = config.form(vec![
        ("grant_type", "authorization_code"),
        ("redirect_uri", redirect_uri),
        ("code_verifier", verifier),
        ("code", code),
    ]);
    let token = request_token(&client, &form).await?;
    let expires_at = now().saturating_add(token.expires_in);
    let refresh_token = token
        .refresh_token
        .filter(|value| !value.is_empty())
        .ok_or(Error::MissingRefresh)?;
    if token.scope.as_deref().is_some_and(|scope| {
        !scope
            .split_ascii_whitespace()
            .any(|item| item == DRIVE_SCOPE)
    }) {
        return Err(Error::DrivePermission);
    }
    let profile = get_profile(&client, &token.access_token).await?;
    Ok(Credential {
        client_id: config.client_id,
        access_token: token.access_token,
        refresh_token,
        expires_at,
        profile,
    })
}

async fn run_login(config: Config, ticket: &Arc<()>) -> AuthResult<SessionStatus> {
    let state = nonce()?;
    let verifier = nonce()?;
    let (listener, redirect_uri) = oauth_loopback::bind().map_err(|_| Error::Listener)?;
    let url = authorization_url(&config, &redirect_uri, &state, &verifier)?;
    crate::platform::open_url(url.as_str());

    let mut callback = oauth_loopback::wait(listener, &redirect_uri, &state)
        .await
        .map_err(|error| {
            if error == "auth_timeout" {
                Error::Timeout
            } else {
                Error::Listener
            }
        })?;
    crate::log::line("[google-auth] callback_recebido");
    let result = async {
        let code = callback.code.map_err(|error| {
            if error == "access_denied" {
                Error::Cancelled
            } else {
                Error::Token
            }
        })?;
        let credential = exchange(config, &redirect_uri, &verifier, &code).await?;
        let mut auth = AUTH.lock().await;
        if !auth
            .pending
            .as_ref()
            .is_some_and(|pending| pending.ticket.ptr_eq(&Arc::downgrade(ticket)))
        {
            return Err(Error::Cancelled);
        }
        save(&credential).await?;
        let profile = credential.profile.clone();
        auth.session = Some(credential);
        crate::log::line("[google-auth] conectado");
        Ok(SessionStatus::from_profile(Some(profile)))
    }
    .await;
    let message = match &result {
        Ok(_) => "Conta Google conectada ao Pablin! Você pode fechar esta aba.",
        Err(error) => error.message(),
    };
    oauth_loopback::write_page(
        &mut callback.stream,
        "200 OK",
        "Pablin · Conta Google",
        message,
    )
    .await;
    result
}

async fn login() -> AuthResult<SessionStatus> {
    let config = Config::load()?;
    // Dropping the ticket also releases this login slot if the command is interrupted.
    let ticket = Arc::new(());
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut auth = AUTH.lock().await;
        if auth
            .pending
            .as_ref()
            .is_some_and(|pending| pending.ticket.strong_count() != 0)
        {
            return Err(Error::LoginPending);
        }
        auth.pending = Some(PendingLogin {
            ticket: Arc::downgrade(&ticket),
            cancel,
        });
    }
    crate::log::line("[google-auth] inicio");
    tokio::select! {
        biased;
        _ = cancelled => Err(Error::Cancelled),
        result = run_login(config, &ticket) => result,
    }
}

async fn logout() -> AuthResult<()> {
    let mut auth = AUTH.lock().await;
    if let Some(pending) = auth.pending.take() {
        let _ = pending.cancel.send(());
    }
    auth.session = None;
    remove_saved().await?;
    crate::log::line("[google-auth] desconectado");
    Ok(())
}

async fn valid_credential(auth: &mut Auth, refresh_margin: u64) -> AuthResult<Option<&Credential>> {
    if auth.session.is_none() {
        auth.session = load_saved().await?;
    }
    let Some(session) = auth.session.as_mut() else {
        return Ok(None);
    };
    let Ok(config) = Config::load() else {
        return Ok(None);
    };
    if session.client_id != config.client_id {
        return Ok(None);
    }
    if session.expires_at <= now().saturating_add(refresh_margin) {
        let client = http()?;
        let form = config.form(vec![
            ("grant_type", "refresh_token"),
            ("refresh_token", &session.refresh_token),
        ]);
        let token = match request_token(&client, &form).await {
            Ok(token) => token,
            Err(Error::InvalidGrant) => {
                auth.session = None;
                remove_saved().await?;
                crate::log::line("[google-auth] sessao_expirada");
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let updated = Credential {
            client_id: config.client_id,
            access_token: token.access_token,
            refresh_token: token
                .refresh_token
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| session.refresh_token.clone()),
            expires_at: now().saturating_add(token.expires_in),
            profile: session.profile.clone(),
        };
        save(&updated).await?;
        *session = updated;
        crate::log::line("[google-auth] sessao_renovada");
    }
    Ok(auth.session.as_ref())
}

async fn session_status() -> AuthResult<SessionStatus> {
    let mut auth = AUTH.lock().await;
    let profile = valid_credential(&mut auth, REFRESH_MARGIN)
        .await?
        .map(|session| session.profile.clone());
    Ok(SessionStatus::from_profile(profile))
}

/// Keep the account stable during a user-initiated Drive operation, including local restore.
pub(crate) struct DriveSession(tokio::sync::MutexGuard<'static, Auth>);

impl DriveSession {
    pub(crate) fn token(&self) -> &str {
        &self
            .0
            .session
            .as_ref()
            .expect("validated Google session")
            .access_token
    }
}

pub(crate) async fn drive_session(min_remaining: Duration) -> Result<Option<DriveSession>, String> {
    let mut auth = AUTH.lock().await;
    let authenticated = report(
        "drive",
        valid_credential(&mut auth, REFRESH_MARGIN.max(min_remaining.as_secs()))
            .await
            .map(|session| session.is_some()),
    )?;
    Ok(authenticated.then_some(DriveSession(auth)))
}

#[tauri::command]
pub async fn google_login() -> Result<SessionStatus, String> {
    report("login", login().await)
}

#[tauri::command]
pub async fn google_logout() -> Result<(), String> {
    report("logout", logout().await)
}

#[tauri::command]
pub async fn google_session_status() -> Result<SessionStatus, String> {
    report("sessao", session_status().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorization_uses_pkce_s256_and_does_not_expose_the_secret() {
        let config = Config {
            client_id: "client".into(),
            client_secret: Some("secret".into()),
        };
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let redirect = "http://127.0.0.1:50412/callback";
        let url = authorization_url(&config, redirect, "state", verifier).unwrap();
        let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(
            query["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(query["redirect_uri"], redirect);
        assert_eq!(query["state"], "state");
        assert_eq!(query["scope"], SCOPES);
        assert_eq!(query["access_type"], "offline");
        assert!(!query.contains_key("client_secret"));
        assert!(!query.contains_key("code_verifier"));
    }

    #[test]
    fn session_result_exposes_only_the_profile() {
        let empty = SessionStatus::from_profile(None);
        assert_eq!(
            serde_json::to_value(empty).unwrap(),
            serde_json::json!({"authenticated": false})
        );
        let status = SessionStatus::from_profile(Some(Profile {
            email: "pablin@example.test".into(),
            name: Some("Pablin".into()),
            picture: Some("https://example.test/picture".into()),
        }));
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "authenticated": true,
                "email": "pablin@example.test",
                "name": "Pablin",
                "picture": "https://example.test/picture"
            })
        );
    }
}
