use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tokio::sync::Mutex;

const WORKSPACE: &str = "https://workspace.webrota.com.br";
const PROJECT: u64 = 58;
const ANALYSIS: u64 = 790;
const TREATMENT: u64 = 794;
const REFRESH_KEY: &str = "taiga-refresh-token";
const CONFLICT: &str = "O card foi alterado. Atualize os detalhes antes de tentar novamente.";
const OUT_OF_QUEUE: &str = "Este card não está mais na fila da Análise.";
const DISCONNECTED: &str = "Conecte sua conta do Taiga para abrir a fila.";
const EXPIRED: &str = "Sua sessão do Taiga terminou. Conecte sua conta novamente.";
const STORAGE: &str = "Não foi possível acessar as credenciais do Taiga no Windows.";
const INVALID_RESPONSE: &str = "O Taiga retornou uma resposta inesperada.";
const UNKNOWN_WRITE: &str =
    "Não foi possível confirmar a alteração. Atualize o card antes de reenviar.";

static HTTP: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .build()
});

#[derive(Clone, Serialize)]
pub struct TaigaAccount {
    id: u64,
    name: String,
}

#[derive(Deserialize)]
struct ApiUser {
    id: u64,
    #[serde(flatten)]
    name: ApiName,
}

#[derive(Deserialize)]
struct ApiName {
    full_name_display: Option<String>,
    full_name: Option<String>,
    name: Option<String>,
    username: Option<String>,
}

impl ApiName {
    fn display_name(&self) -> Option<String> {
        [
            self.full_name_display.as_deref(),
            self.full_name.as_deref(),
            self.name.as_deref(),
            self.username.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|name| !name.is_empty())
        .map(str::to_owned)
    }
}

impl From<ApiUser> for TaigaAccount {
    fn from(user: ApiUser) -> Self {
        Self {
            id: user.id,
            name: user
                .name
                .display_name()
                .unwrap_or_else(|| format!("Usuário #{}", user.id)),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Userstories,
    Tasks,
    Issues,
}

impl Kind {
    fn parse(kind: &str) -> Result<Self, String> {
        match kind {
            "userstories" => Ok(Self::Userstories),
            "tasks" => Ok(Self::Tasks),
            "issues" => Ok(Self::Issues),
            _ => Err("Tipo de card inválido.".into()),
        }
    }

    fn endpoint(self) -> &'static str {
        match self {
            Self::Userstories => "userstories",
            Self::Tasks => "tasks",
            Self::Issues => "issues",
        }
    }

    fn history_segment(self) -> &'static str {
        match self {
            Self::Userstories => "userstory",
            Self::Tasks => "task",
            Self::Issues => "issue",
        }
    }

    fn web_segment(self) -> &'static str {
        match self {
            Self::Userstories => "us",
            _ => self.history_segment(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum QueueStatus {
    Analysis,
    Treatment,
}

#[derive(Serialize)]
pub struct TaigaCard {
    kind: Kind,
    id: u64,
    #[serde(rename = "ref")]
    reference: u64,
    title: String,
    status: QueueStatus,
    assignee: Option<TaigaAccount>,
    version: u64,
}

#[derive(Serialize)]
pub struct TaigaQueue {
    account: TaigaAccount,
    cards: Vec<TaigaCard>,
}

#[derive(Serialize)]
pub struct TaigaDetail {
    card: TaigaCard,
    description: String,
    comments: Vec<TaigaComment>,
    url: String,
    attachments: Vec<TaigaAttachment>,
}

#[derive(Serialize)]
pub struct TaigaWrite {
    detail: Option<TaigaDetail>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaigaComment {
    author: String,
    text: String,
    created_at: String,
}

#[derive(Serialize)]
struct TaigaAttachment {
    name: String,
    url: String,
}

#[derive(Deserialize)]
struct ApiCard {
    id: u64,
    #[serde(rename = "ref")]
    reference: u64,
    subject: String,
    project: u64,
    status: u64,
    assigned_to: Option<u64>,
    assigned_to_extra_info: Option<ApiName>,
    version: u64,
    description: Option<String>,
    project_extra_info: Option<ApiProject>,
}

#[derive(Deserialize)]
struct ApiProject {
    slug: String,
}

#[derive(Deserialize)]
struct ApiAttachment {
    project: u64,
    object_id: u64,
    name: Option<String>,
    url: Option<String>,
}

#[derive(Deserialize)]
struct ApiHistoryEntry {
    user: Option<ApiName>,
    comment: Option<String>,
    created_at: Option<String>,
    delete_comment_date: Option<String>,
    #[serde(default)]
    is_hidden: bool,
}

impl ApiCard {
    fn summary(&self, kind: Kind) -> Option<TaigaCard> {
        let status = match (self.project, self.status) {
            (PROJECT, ANALYSIS) => QueueStatus::Analysis,
            (PROJECT, TREATMENT) => QueueStatus::Treatment,
            _ => return None,
        };
        Some(TaigaCard {
            kind,
            id: self.id,
            reference: self.reference,
            title: self.subject.clone(),
            status,
            assignee: self.assigned_to.map(|id| TaigaAccount {
                id,
                name: self
                    .assigned_to_extra_info
                    .as_ref()
                    .and_then(ApiName::display_name)
                    .unwrap_or_else(|| format!("Usuário #{id}")),
            }),
            version: self.version,
        })
    }

    fn checked_summary(&self, kind: Kind, id: u64) -> Result<TaigaCard, String> {
        if self.id != id {
            return Err(INVALID_RESPONSE.into());
        }
        self.summary(kind).ok_or_else(|| OUT_OF_QUEUE.into())
    }

    fn detail(
        self,
        card: TaigaCard,
        comments: Vec<TaigaComment>,
        attachments: Vec<TaigaAttachment>,
    ) -> Result<TaigaDetail, String> {
        let project = self.project_extra_info.ok_or(INVALID_RESPONSE)?;
        let slug = project.slug.trim();
        if slug.is_empty() || slug == "." || slug == ".." {
            return Err(INVALID_RESPONSE.into());
        }
        let mut url = Url::parse(WORKSPACE).map_err(|_| INVALID_RESPONSE)?;
        url.path_segments_mut()
            .map_err(|_| INVALID_RESPONSE)?
            .extend([
                "project",
                slug,
                card.kind.web_segment(),
                &card.reference.to_string(),
            ]);
        Ok(TaigaDetail {
            card,
            description: self.description.unwrap_or_default(),
            comments,
            url: url.into(),
            attachments,
        })
    }
}

impl ApiAttachment {
    fn workspace_attachment(self, id: u64) -> Option<TaigaAttachment> {
        if self.project != PROJECT || self.object_id != id {
            return None;
        }
        let url = workspace_link(self.url.as_deref()?)?;
        let name = self
            .name
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "Anexo".into());
        Some(TaigaAttachment {
            name,
            url: url.into(),
        })
    }
}

fn workspace_link(link: &str) -> Option<Url> {
    let base = Url::parse(WORKSPACE).ok()?;
    let url = base.join(link.trim()).ok()?;
    (url.origin() == base.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() != "/")
        .then_some(url)
}

fn check_version(card: &TaigaCard, version: u64) -> Result<(), String> {
    if card.version != version {
        return Err(CONFLICT.into());
    }
    Ok(())
}

fn check_claim(card: &TaigaCard, account_id: u64) -> Result<(), String> {
    if card.status != QueueStatus::Analysis {
        return Err("Somente cards em análise podem ser assumidos.".into());
    }
    if card
        .assignee
        .as_ref()
        .is_some_and(|user| user.id != account_id)
    {
        return Err("Este card já está atribuído a outra pessoa.".into());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Tokens {
    auth_token: String,
    #[serde(alias = "refresh_token")]
    refresh: Option<String>,
}

#[derive(Deserialize)]
struct Login {
    #[serde(flatten)]
    user: ApiUser,
    #[serde(flatten)]
    tokens: Tokens,
}

struct Session {
    account: TaigaAccount,
    auth_token: String,
    refresh: String,
}

#[derive(Default)]
pub struct TaigaState {
    session: Mutex<Option<Session>>,
}

#[derive(Debug)]
enum ApiError {
    Status(StatusCode),
    Transport,
    Invalid,
}

impl ApiError {
    fn message(self) -> String {
        match self {
            Self::Status(StatusCode::UNAUTHORIZED) => EXPIRED,
            Self::Status(StatusCode::FORBIDDEN) => {
                "Sua conta não tem permissão para esta ação no Taiga."
            }
            Self::Status(StatusCode::NOT_FOUND) => "O card não está disponível no Taiga.",
            Self::Status(StatusCode::TOO_MANY_REQUESTS) => {
                "O Taiga está limitando os acessos. Aguarde e tente novamente."
            }
            Self::Status(_) => "O Taiga não conseguiu concluir a solicitação.",
            Self::Transport => "Não foi possível se conectar ao Taiga. Verifique a conexão.",
            Self::Invalid => INVALID_RESPONSE,
        }
        .into()
    }

    fn auth_rejected(&self) -> bool {
        matches!(
            self,
            Self::Status(
                StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            )
        )
    }
}

fn request(method: Method, path: &str) -> Result<RequestBuilder, ApiError> {
    let client = HTTP.as_ref().map_err(|_| ApiError::Transport)?;
    Ok(client.request(method, format!("{WORKSPACE}/api/v1/{path}")))
}

async fn send(request: RequestBuilder) -> Result<Response, ApiError> {
    let response = request.send().await.map_err(|_| ApiError::Transport)?;
    if !response.status().is_success() {
        return Err(ApiError::Status(response.status()));
    }
    Ok(response)
}

async fn read_json<T: DeserializeOwned>(response: Response) -> Result<T, ApiError> {
    response.json().await.map_err(|_| ApiError::Invalid)
}

async fn saved_refresh() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let entry = crate::secrets::internal_entry(REFRESH_KEY).map_err(|_| STORAGE)?;
        match entry.get_password() {
            Ok(value) => Ok((!value.is_empty()).then_some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(STORAGE),
        }
    })
    .await
    .map_err(|_| STORAGE)?
    .map_err(str::to_owned)
}

async fn save_refresh(value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::secrets::set_internal(REFRESH_KEY, &value).map_err(|_| STORAGE)
    })
    .await
    .map_err(|_| STORAGE)?
    .map_err(str::to_owned)
}

async fn renew(refresh: &str) -> Result<Tokens, ApiError> {
    let response =
        send(request(Method::POST, "auth/refresh")?.json(&json!({ "refresh": refresh }))).await?;
    let tokens: Tokens = read_json(response).await?;
    if tokens.auth_token.is_empty() {
        return Err(ApiError::Invalid);
    }
    Ok(tokens)
}

async fn rotating_refresh(previous: String, next: Option<String>) -> Result<String, String> {
    let Some(next) = next.filter(|next| !next.is_empty() && *next != previous) else {
        return Ok(previous);
    };
    save_refresh(next.clone()).await?;
    Ok(next)
}

async fn restore_session() -> Result<Option<Session>, String> {
    let Some(refresh) = saved_refresh().await? else {
        return Ok(None);
    };
    let tokens = match renew(&refresh).await {
        Ok(tokens) => tokens,
        Err(error) if error.auth_rejected() => {
            save_refresh(String::new()).await?;
            return Ok(None);
        }
        Err(error) => return Err(error.message()),
    };
    let refresh = rotating_refresh(refresh, tokens.refresh).await?;
    let response = send(
        request(Method::GET, "users/me")
            .map_err(ApiError::message)?
            .bearer_auth(&tokens.auth_token),
    )
    .await
    .map_err(ApiError::message)?;
    let user: ApiUser = read_json(response).await.map_err(ApiError::message)?;
    Ok(Some(Session {
        account: user.into(),
        auth_token: tokens.auth_token,
        refresh,
    }))
}

async fn ensure_session(session: &mut Option<Session>) -> Result<&mut Session, String> {
    if session.is_none() {
        *session = restore_session().await?;
    }
    session.as_mut().ok_or_else(|| DISCONNECTED.into())
}

async fn write_account(session: &mut Option<Session>, expected_id: u64) -> Result<u64, String> {
    let account_id = ensure_session(session).await?.account.id;
    if account_id != expected_id {
        return Err("A conta do Taiga mudou. Atualize a fila antes de continuar.".into());
    }
    Ok(account_id)
}

async fn get(
    session: &mut Option<Session>,
    path: &str,
    query: &[(&str, u64)],
) -> Result<Response, String> {
    let active = ensure_session(session).await?;
    let response = send(
        request(Method::GET, path)
            .map_err(ApiError::message)?
            .bearer_auth(&active.auth_token)
            .query(query),
    )
    .await;
    if !matches!(response, Err(ApiError::Status(StatusCode::UNAUTHORIZED))) {
        return response.map_err(ApiError::message);
    }

    let tokens = match renew(&active.refresh).await {
        Ok(tokens) => tokens,
        Err(error) if error.auth_rejected() => {
            save_refresh(String::new()).await?;
            *session = None;
            return Err(EXPIRED.into());
        }
        Err(error) => return Err(error.message()),
    };
    active.refresh = rotating_refresh(active.refresh.clone(), tokens.refresh).await?;
    active.auth_token = tokens.auth_token;
    send(
        request(Method::GET, path)
            .map_err(ApiError::message)?
            .bearer_auth(&active.auth_token)
            .query(query),
    )
    .await
    .map_err(ApiError::message)
}

async fn paged_get<T: DeserializeOwned>(
    session: &mut Option<Session>,
    path: &str,
    filters: &[(&str, u64)],
) -> Result<Vec<T>, String> {
    let mut results = Vec::new();
    let mut query = filters.to_vec();
    query.push(("page", 1));
    for page in 1..=200 {
        query[filters.len()].1 = page;
        let response = get(session, path, &query).await?;
        // The header contains a URL. Rebuild the next request with the same endpoint and filters.
        let has_next = response
            .headers()
            .get("x-pagination-next")
            .is_some_and(|header| !header.is_empty());
        results.extend(
            read_json::<Vec<T>>(response)
                .await
                .map_err(ApiError::message)?,
        );
        if !has_next {
            return Ok(results);
        }
    }
    Err("O Taiga retornou páginas demais para esta consulta.".into())
}

async fn load_card(session: &mut Option<Session>, kind: Kind, id: u64) -> Result<ApiCard, String> {
    let response = get(session, &format!("{}/{id}", kind.endpoint()), &[]).await?;
    read_json(response).await.map_err(ApiError::message)
}

async fn build_detail(
    session: &mut Option<Session>,
    kind: Kind,
    id: u64,
    raw: ApiCard,
) -> Result<TaigaDetail, String> {
    let card = raw.checked_summary(kind, id)?;
    let history: Vec<ApiHistoryEntry> = paged_get(
        session,
        &format!("history/{}/{id}", kind.history_segment()),
        &[],
    )
    .await?;
    let comments = history
        .into_iter()
        .filter_map(|entry| {
            if entry.is_hidden
                || entry
                    .delete_comment_date
                    .is_some_and(|value| !value.is_empty())
            {
                return None;
            }
            let text = entry.comment?;
            if text.trim().is_empty() {
                return None;
            }
            Some(TaigaComment {
                author: entry
                    .user
                    .as_ref()
                    .and_then(ApiName::display_name)
                    .unwrap_or_else(|| "Usuário do Taiga".into()),
                text,
                created_at: entry.created_at.unwrap_or_default(),
            })
        })
        .collect();
    let attachments: Vec<ApiAttachment> = paged_get(
        session,
        &format!("{}/attachments", kind.endpoint()),
        &[("project", PROJECT), ("object_id", id)],
    )
    .await
    .unwrap_or_default();
    raw.detail(
        card,
        comments,
        attachments
            .into_iter()
            .filter_map(|attachment| attachment.workspace_attachment(id))
            .collect(),
    )
}

async fn update_card(
    session: &mut Option<Session>,
    kind: Kind,
    id: u64,
    change: Value,
) -> Result<TaigaWrite, String> {
    let active = session.as_ref().ok_or(DISCONNECTED)?;
    let request = request(Method::PATCH, &format!("{}/{id}", kind.endpoint()))
        .map_err(ApiError::message)?
        .bearer_auth(&active.auth_token)
        .json(&change);
    let response = request.send().await.map_err(|_| UNKNOWN_WRITE)?;
    let status = response.status();
    if !status.is_success() {
        if status.is_server_error() {
            return Err(UNKNOWN_WRITE.into());
        }
        if matches!(
            status,
            StatusCode::CONFLICT | StatusCode::PRECONDITION_FAILED
        ) || (status == StatusCode::BAD_REQUEST
            && read_json::<Value>(response)
                .await
                .is_ok_and(|body| body.get("version").is_some()))
        {
            return Err(CONFLICT.into());
        }
        return Err(ApiError::Status(status).message());
    }
    let detail = match load_card(session, kind, id).await {
        Ok(card) => build_detail(session, kind, id, card).await.ok(),
        Err(_) => None,
    };
    Ok(TaigaWrite { detail })
}

fn authorized(window: &WebviewWindow, settings_only: bool) -> Result<(), String> {
    if window.label() == crate::HUB_LABEL
        || (!settings_only && window.label() == crate::island::WINDOW_LABEL)
    {
        return Ok(());
    }
    Err("Esta janela não tem acesso ao Taiga.".into())
}

#[tauri::command]
pub async fn taiga_account(
    window: WebviewWindow,
    state: State<'_, TaigaState>,
) -> Result<Option<TaigaAccount>, String> {
    authorized(&window, false)?;
    let mut session = state.session.lock().await;
    if session.is_none() {
        *session = restore_session().await?;
    }
    Ok(session.as_ref().map(|session| session.account.clone()))
}

#[tauri::command]
pub async fn taiga_login(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, TaigaState>,
    username: String,
    password: String,
) -> Result<TaigaAccount, String> {
    authorized(&window, true)?;
    let username = username.trim();
    if username.is_empty() || password.is_empty() {
        return Err("Informe o usuário e a senha do Taiga.".into());
    }
    let mut session = state.session.lock().await;
    let response = send(
        request(Method::POST, "auth")
            .map_err(ApiError::message)?
            .json(&json!({ "type": "normal", "username": username, "password": password })),
    )
    .await
    .map_err(|error| {
        if error.auth_rejected() {
            "O Taiga recusou o login. Confira o usuário e a senha.".into()
        } else {
            error.message()
        }
    })?;
    let login: Login = read_json(response).await.map_err(ApiError::message)?;
    let refresh = login
        .tokens
        .refresh
        .filter(|value| !value.is_empty())
        .ok_or(INVALID_RESPONSE)?;
    if login.tokens.auth_token.is_empty() {
        return Err(INVALID_RESPONSE.into());
    }
    let account: TaigaAccount = login.user.into();
    save_refresh(refresh.clone()).await?;
    *session = Some(Session {
        account: account.clone(),
        auth_token: login.tokens.auth_token,
        refresh,
    });
    drop(session);
    let _ = app.emit("taiga-account-changed", ());
    Ok(account)
}

#[tauri::command]
pub async fn taiga_logout(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, TaigaState>,
) -> Result<(), String> {
    authorized(&window, true)?;
    let mut session = state.session.lock().await;
    save_refresh(String::new()).await?;
    *session = None;
    drop(session);
    let _ = app.emit("taiga-account-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn taiga_list(
    window: WebviewWindow,
    state: State<'_, TaigaState>,
) -> Result<TaigaQueue, String> {
    authorized(&window, false)?;
    let mut session = state.session.lock().await;
    let account = ensure_session(&mut session).await?.account.clone();
    let mut cards = Vec::new();
    let mut unique_cards = HashSet::new();
    for kind in [Kind::Userstories, Kind::Tasks, Kind::Issues] {
        for status in [ANALYSIS, TREATMENT] {
            let rows: Vec<ApiCard> = paged_get(
                &mut session,
                kind.endpoint(),
                &[("project", PROJECT), ("status", status)],
            )
            .await?;
            for row in rows {
                if row.status == status {
                    if let Some(card) = row
                        .summary(kind)
                        .filter(|card| unique_cards.insert((kind, card.id)))
                    {
                        cards.push(card);
                    }
                }
            }
        }
    }
    cards.sort_by_key(|card| {
        (
            card.status == QueueStatus::Treatment,
            std::cmp::Reverse(card.reference),
        )
    });
    Ok(TaigaQueue { account, cards })
}

#[tauri::command]
pub async fn taiga_detail(
    window: WebviewWindow,
    state: State<'_, TaigaState>,
    kind: String,
    id: u64,
) -> Result<TaigaDetail, String> {
    authorized(&window, false)?;
    let kind = Kind::parse(&kind)?;
    let mut session = state.session.lock().await;
    let card = load_card(&mut session, kind, id).await?;
    build_detail(&mut session, kind, id, card).await
}

#[tauri::command]
pub async fn taiga_claim(
    window: WebviewWindow,
    state: State<'_, TaigaState>,
    kind: String,
    id: u64,
    version: u64,
    account_id: u64,
) -> Result<TaigaWrite, String> {
    authorized(&window, false)?;
    let kind = Kind::parse(&kind)?;
    let mut session = state.session.lock().await;
    let authenticated_id = write_account(&mut session, account_id).await?;
    let card = load_card(&mut session, kind, id)
        .await?
        .checked_summary(kind, id)?;
    check_version(&card, version)?;
    check_claim(&card, authenticated_id)?;
    update_card(
        &mut session,
        kind,
        id,
        json!({ "version": version, "assigned_to": authenticated_id, "status": TREATMENT }),
    )
    .await
}

#[tauri::command]
pub async fn taiga_reply(
    window: WebviewWindow,
    state: State<'_, TaigaState>,
    kind: String,
    id: u64,
    version: u64,
    account_id: u64,
    text: String,
) -> Result<TaigaWrite, String> {
    authorized(&window, false)?;
    let kind = Kind::parse(&kind)?;
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 1_000 {
        return Err("Escreva uma devolutiva de 1 a 1.000 caracteres.".into());
    }
    let mut session = state.session.lock().await;
    write_account(&mut session, account_id).await?;
    let card = load_card(&mut session, kind, id)
        .await?
        .checked_summary(kind, id)?;
    check_version(&card, version)?;
    update_card(
        &mut session,
        kind,
        id,
        json!({ "version": version, "comment": text }),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn writes_reject_a_view_still_showing_another_account() {
        let mut session = Some(Session {
            account: TaigaAccount {
                id: 42,
                name: "Ana".into(),
            },
            auth_token: String::new(),
            refresh: String::new(),
        });
        assert!(write_account(&mut session, 12).await.is_err());
        assert_eq!(write_account(&mut session, 42).await, Ok(42));
    }

    #[test]
    fn taiga_login_response_yields_only_the_account_for_ipc() {
        let login: Login = serde_json::from_value(json!({
            "id": 42,
            "username": "ana",
            "full_name_display": "Ana Silva",
            "auth_token": "example-access-token",
            "refresh": "example-refresh-token"
        }))
        .unwrap();
        assert_eq!(login.tokens.auth_token, "example-access-token");
        assert_eq!(
            login.tokens.refresh.as_deref(),
            Some("example-refresh-token")
        );
        assert_eq!(
            json!(TaigaAccount::from(login.user)),
            json!({"id": 42, "name": "Ana Silva"})
        );
    }

    #[test]
    fn only_the_enabled_project_and_statuses_become_queue_cards() {
        let mut card: ApiCard = serde_json::from_value(json!({
            "id": 20,
            "ref": 42,
            "subject": "Conferir solicitação",
            "project": PROJECT,
            "status": ANALYSIS,
            "assigned_to": 9,
            "assigned_to_extra_info": {"full_name_display": "Ana"},
            "version": 3
        }))
        .unwrap();
        assert_eq!(
            json!(card.summary(Kind::Userstories)),
            json!({
                "kind": "userstories",
                "id": 20,
                "ref": 42,
                "title": "Conferir solicitação",
                "status": "analysis",
                "assignee": {"id": 9, "name": "Ana"},
                "version": 3
            })
        );
        assert!(card.checked_summary(Kind::Userstories, 21).is_err());
        card.project = 59;
        assert!(card.summary(Kind::Userstories).is_none());
        card.project = PROJECT;
        card.status = 795;
        assert!(card.summary(Kind::Userstories).is_none());
    }

    #[test]
    fn claims_reject_an_old_version_and_someone_elses_assignment() {
        let mut card = TaigaCard {
            kind: Kind::Userstories,
            id: 15,
            reference: 42,
            title: "Conferir solicitação".into(),
            status: QueueStatus::Analysis,
            assignee: None,
            version: 3,
        };
        assert_eq!(check_version(&card, 2), Err(CONFLICT.into()));
        assert_eq!(check_claim(&card, 7), Ok(()));
        card.assignee = Some(TaigaAccount {
            id: 8,
            name: "Ana".into(),
        });
        assert!(check_claim(&card, 7).is_err());
        assert_eq!(check_claim(&card, 8), Ok(()));
        card.status = QueueStatus::Treatment;
        assert!(check_claim(&card, 8).is_err());
    }

    #[test]
    fn attachment_links_are_https_and_stay_on_the_workspace_origin() {
        assert!(workspace_link("/media/attachments/arquivo.pdf").is_some());
        assert!(workspace_link("https://workspace.webrota.com.br/media/arquivo.pdf").is_some());
        for invalid in [
            "http://workspace.webrota.com.br/media/arquivo.pdf",
            "//example.com/media/arquivo.pdf",
            "https://workspace.webrota.com.br.example.com/arquivo.pdf",
            "https://workspace.webrota.com.br:444/arquivo.pdf",
            "https://user@workspace.webrota.com.br/arquivo.pdf",
            "javascript:alert(1)",
        ] {
            assert!(workspace_link(invalid).is_none(), "{invalid}");
        }
    }
}
