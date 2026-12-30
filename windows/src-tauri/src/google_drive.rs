//! Explicit, user-initiated backup of portable preferences in the user's My Drive.

mod config;

use std::time::Duration;

use reqwest::{Client, Method, RequestBuilder, Response, StatusCode};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::{
    sync::{oneshot, Mutex},
    time::timeout,
};

use crate::{google_auth, Shared, HUB_LABEL};
use config::Backup;

const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const CONFIG_TYPE: &str = "application/json";
const MARKDOWN_TYPE: &str = "text/markdown";
const MAX_BODY: usize = 128 * 1024;
const DEADLINE: Duration = Duration::from_secs(35);
static SYNC: Mutex<()> = Mutex::const_new(());

#[derive(Debug)]
pub(crate) enum Error {
    WrongWindow,
    Busy,
    Confirm,
    NotAuthenticated,
    Login(String),
    Network,
    Drive,
    Permission,
    Missing,
    Multiple,
    SharedFile,
    InvalidBackup,
    LocalSave,
    LocalChanged,
    RemoteChanged,
    InvalidNote,
}

impl From<Error> for String {
    fn from(error: Error) -> Self {
        match error {
            Error::WrongWindow => "Use Configurações → Geral → Conta Google para sincronizar.",
            Error::Busy => "Já existe uma sincronização em andamento.",
            Error::Confirm => "Confirme a restauração das preferências locais.",
            Error::NotAuthenticated => "Entre com Google para sincronizar as configurações.",
            Error::Login(message) => return message,
            Error::Network => "Não foi possível concluir a comunicação com o Google Drive. Confira a conexão e tente novamente.",
            Error::Drive => "O Google Drive não concluiu a operação. Tente novamente.",
            Error::Permission => "O Google Drive recusou o acesso. Confira se a API do Drive está ativada e reconecte a conta.",
            Error::Missing => "Ainda não há um backup Pablin/config.json no Google Drive desta conta.",
            Error::Multiple => "Há mais de um backup do Pablin com o mesmo nome no Google Drive.",
            Error::SharedFile => "O backup do Pablin precisa estar em uma pasta privada no seu Google Drive.",
            Error::InvalidBackup => "O arquivo de configurações no Google Drive é inválido ou de uma versão incompatível.",
            Error::LocalSave => "Não foi possível gravar as preferências no Pablin.",
            Error::LocalChanged => "As preferências locais mudaram durante o download. Confirme a restauração novamente.",
            Error::RemoteChanged => "Uma nota mudou no Google Drive durante a sincronização. Tente novamente.",
            Error::InvalidNote => "O Drive não retornou um arquivo Markdown UTF-8 válido dentro do limite de tamanho.",
        }.to_owned()
    }
}

pub(crate) struct Drive<'a> {
    http: Client,
    token: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct File {
    id: String,
    #[serde(default)]
    shared: bool,
    #[serde(default)]
    pub(crate) name: String,
    #[serde(default)]
    mime_type: String,
    pub(crate) modified_time: Option<String>,
    version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilePage {
    #[serde(default)]
    files: Vec<File>,
    next_page_token: Option<String>,
}

impl File {
    fn private(self) -> Result<Self, Error> {
        if self.shared {
            return Err(Error::SharedFile);
        }
        // IDs returned by Drive are also used in URL path and Drive query literals.
        if self.id.is_empty()
            || self.id.len() > 256
            || !self
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(Error::Drive);
        }
        Ok(self)
    }
}

impl<'a> Drive<'a> {
    pub(crate) fn new(token: &'a str) -> Result<Self, Error> {
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| Error::Network)?;
        Ok(Self { http, token })
    }

    fn request(&self, method: Method, url: &str) -> RequestBuilder {
        self.http.request(method, url).bearer_auth(self.token)
    }

    async fn find(
        &self,
        name: &str,
        kind: &str,
        mime: &str,
        parent: &str,
    ) -> Result<Option<File>, Error> {
        let query = format!(
            "name = '{name}' and '{parent}' in parents and 'me' in owners and trashed = false \
             and mimeType = '{mime}' and appProperties has {{ key='pablinKind' and value='{kind}' }}"
        );
        let mut found = self
            .list(&query, "nextPageToken,files(id,shared)")
            .await?
            .into_iter();
        let first = found.next();
        if found.next().is_some() {
            return Err(Error::Multiple);
        }
        first.map(File::private).transpose()
    }

    async fn list(&self, query: &str, fields: &str) -> Result<Vec<File>, Error> {
        let mut page_token = None::<String>;
        let mut files = Vec::new();
        loop {
            let mut request = self.request(Method::GET, FILES).query(&[
                ("q", query),
                ("corpora", "user"),
                ("spaces", "drive"),
                ("pageSize", "100"),
                ("fields", fields),
            ]);
            if let Some(token) = &page_token {
                request = request.query(&[("pageToken", token)]);
            }
            let page: FilePage = read_json(request).await?;
            files.extend(page.files);
            if page.next_page_token.is_none() {
                return Ok(files);
            }
            if page.next_page_token == page_token {
                return Err(Error::Drive);
            }
            page_token = page.next_page_token;
        }
    }

    async fn folder(&self, create: bool) -> Result<File, Error> {
        self.folder_at("Pablin", "folder", "root", create).await
    }

    async fn folder_at(
        &self,
        name: &str,
        kind: &str,
        parent: &str,
        create: bool,
    ) -> Result<File, Error> {
        if let Some(folder) = self.find(name, kind, FOLDER_MIME, parent).await? {
            return Ok(folder);
        }
        if !create {
            return Err(Error::Missing);
        }
        let mut metadata =
            json!({"name": name, "mimeType": FOLDER_MIME, "appProperties": {"pablinKind": kind}});
        if parent != "root" {
            metadata["parents"] = json!([parent]);
        }
        let folder: File = read_json(
            self.request(Method::POST, FILES)
                .query(&[("fields", "id,shared")])
                .json(&metadata),
        )
        .await?;
        folder.private()
    }

    async fn config_file(&self, folder: &File) -> Result<Option<File>, Error> {
        self.find("config.json", "config", CONFIG_TYPE, &folder.id)
            .await
    }

    async fn read_config(&self) -> Result<Backup, Error> {
        let folder = self.folder(false).await?;
        let file = self.config_file(&folder).await?.ok_or(Error::Missing)?;
        let response = send(
            self.request(Method::GET, &format!("{FILES}/{}", file.id))
                .query(&[("alt", "media")]),
        )
        .await?;
        let bytes = crate::net::read_capped(response, MAX_BODY)
            .await
            .map_err(|_| Error::InvalidBackup)?;
        Backup::decode(&bytes)
    }

    async fn write_config(&self, backup: &Backup) -> Result<(), Error> {
        let folder = self.folder(true).await?;
        let existing = self.config_file(&folder).await?;
        let (method, url, metadata) = if let Some(file) = existing {
            (Method::PATCH, format!("{UPLOAD}/{}", file.id), json!({}))
        } else {
            (
                Method::POST,
                UPLOAD.to_owned(),
                json!({
                    "name": "config.json", "mimeType": CONFIG_TYPE,
                    "parents": [folder.id], "appProperties": {"pablinKind": "config"},
                }),
            )
        };
        let (content_type, body) = multipart(&metadata, backup)?;
        self.upload(method, &url, content_type, body).await
    }

    async fn upload(
        &self,
        method: Method,
        url: &str,
        content_type: String,
        body: String,
    ) -> Result<(), Error> {
        send(
            self.request(method, url)
                .query(&[("uploadType", "multipart"), ("fields", "id")])
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(body),
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn vault_folder(&self) -> Result<File, Error> {
        let root = self.folder(true).await?;
        self.folder_at("vault", "vault", &root.id, true).await
    }

    pub(crate) async fn vault_notes(&self, folder: &File) -> Result<Vec<File>, Error> {
        let query = format!(
            "'{}' in parents and 'me' in owners and trashed = false",
            folder.id
        );
        self.list(
            &query,
            "nextPageToken,files(id,name,mimeType,shared,modifiedTime,version)",
        )
        .await?
        .into_iter()
        .filter(|file| {
            !file.mime_type.starts_with("application/vnd.google-apps.")
                && file
                    .name
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("md"))
        })
        .map(File::private)
        .collect()
    }

    async fn check_version(&self, file: &File) -> Result<(), Error> {
        let current: File = read_json(
            self.request(Method::GET, &format!("{FILES}/{}", file.id))
                .query(&[("fields", "id,shared,modifiedTime,version")]),
        )
        .await?;
        let current = current.private()?;
        if file.version.is_none()
            || file.version != current.version
            || file.modified_time != current.modified_time
        {
            return Err(Error::RemoteChanged);
        }
        Ok(())
    }

    pub(crate) async fn read_markdown(
        &self,
        file: &File,
        max_bytes: usize,
    ) -> Result<String, Error> {
        let response = send(
            self.request(Method::GET, &format!("{FILES}/{}", file.id))
                .query(&[("alt", "media")]),
        )
        .await?;
        let bytes = crate::net::read_capped(response, max_bytes)
            .await
            .map_err(|_| Error::InvalidNote)?;
        let text = String::from_utf8(bytes).map_err(|_| Error::InvalidNote)?;
        self.check_version(file).await?;
        Ok(text)
    }

    pub(crate) async fn write_markdown(
        &self,
        folder: &File,
        file: Option<&File>,
        filename: &str,
        text: &str,
        modified_time: &str,
    ) -> Result<(), Error> {
        let (method, url, metadata) = if let Some(file) = file {
            self.check_version(file).await?;
            (
                Method::PATCH,
                format!("{UPLOAD}/{}", file.id),
                json!({"modifiedTime": modified_time}),
            )
        } else {
            (
                Method::POST,
                UPLOAD.to_owned(),
                json!({
                    "name": filename, "mimeType": MARKDOWN_TYPE,
                    "parents": [folder.id], "modifiedTime": modified_time,
                }),
            )
        };
        let (content_type, body) = multipart_text(&metadata, MARKDOWN_TYPE, text)?;
        self.upload(method, &url, content_type, body).await
    }
}

fn multipart(metadata: &Value, backup: &Backup) -> Result<(String, String), Error> {
    let content = serde_json::to_string_pretty(backup).map_err(|_| Error::InvalidBackup)?;
    if content.len() > MAX_BODY {
        return Err(Error::InvalidBackup);
    }
    multipart_text(metadata, CONFIG_TYPE, &content)
}

fn multipart_text(metadata: &Value, mime: &str, content: &str) -> Result<(String, String), Error> {
    let mut random = [0; 16];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| Error::Drive)?;
    let boundary = format!("pablin-{:032x}", u128::from_be_bytes(random));
    let body = format!(
        "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n\
         --{boundary}\r\nContent-Type: {mime}\r\n\r\n{content}\r\n--{boundary}--\r\n"
    );
    Ok((format!("multipart/related; boundary={boundary}"), body))
}

async fn send(request: RequestBuilder) -> Result<Response, Error> {
    let response = request.send().await.map_err(|_| Error::Network)?;
    match response.status() {
        status if status.is_success() => Ok(response),
        StatusCode::UNAUTHORIZED => Err(Error::NotAuthenticated),
        StatusCode::FORBIDDEN => Err(Error::Permission),
        StatusCode::NOT_FOUND => Err(Error::Missing),
        status if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS => {
            Err(Error::Network)
        }
        _ => Err(Error::Drive),
    }
}

async fn read_json<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, Error> {
    let response = send(request).await?;
    let bytes = crate::net::read_capped(response, MAX_BODY)
        .await
        .map_err(|_| Error::Network)?;
    serde_json::from_slice(&bytes).map_err(|_| Error::Drive)
}

fn check_window(window: &WebviewWindow) -> Result<(), Error> {
    if window.label() == HUB_LABEL {
        Ok(())
    } else {
        Err(Error::WrongWindow)
    }
}

async fn apply_backup(
    app: &AppHandle,
    backup: Backup,
    expected: config::Preferences,
) -> Result<bool, Error> {
    let (done, result) = oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let apply = || {
            let shared = handle.state::<Shared>();
            let (previous, next) = {
                let mut current = shared.settings.lock().map_err(|_| Error::LocalSave)?;
                if Backup::new(&current).preferences != expected {
                    return Err(Error::LocalChanged);
                }
                let mut next = current.clone();
                if !backup.preferences.apply(&mut next) {
                    return Ok(false);
                }
                crate::settings::save(&next).map_err(|_| Error::LocalSave)?;
                let previous = std::mem::replace(&mut *current, next.clone());
                (previous, next)
            };
            crate::notify_settings_saved(&handle, &shared, &previous, next);
            Ok(true)
        };
        let _ = done.send(apply());
    })
    .map_err(|_| Error::LocalSave)?;
    result.await.map_err(|_| Error::LocalSave)?
}

#[tauri::command]
pub async fn drive_sync_config_push(
    window: WebviewWindow,
    shared: tauri::State<'_, Shared>,
) -> Result<(), String> {
    check_window(&window)?;
    let _sync = SYNC.try_lock().map_err(|_| Error::Busy)?;
    let session = google_auth::drive_session(DEADLINE)
        .await
        .map_err(Error::Login)?
        .ok_or(Error::NotAuthenticated)?;
    let backup = {
        let settings = shared.settings.lock().map_err(|_| Error::LocalSave)?;
        Backup::new(&settings)
    };
    let drive = Drive::new(session.token())?;
    timeout(DEADLINE, drive.write_config(&backup))
        .await
        .map_err(|_| Error::Network)??;
    Ok(())
}

#[tauri::command]
pub async fn drive_sync_config_pull(
    app: AppHandle,
    window: WebviewWindow,
    shared: tauri::State<'_, Shared>,
    confirmed: bool,
) -> Result<bool, String> {
    check_window(&window)?;
    if !confirmed {
        return Err(Error::Confirm.into());
    }
    let _sync = SYNC.try_lock().map_err(|_| Error::Busy)?;
    let expected = {
        let settings = shared.settings.lock().map_err(|_| Error::LocalSave)?;
        Backup::new(&settings).preferences
    };
    let session = google_auth::drive_session(DEADLINE)
        .await
        .map_err(Error::Login)?
        .ok_or(Error::NotAuthenticated)?;
    let drive = Drive::new(session.token())?;
    let backup = timeout(DEADLINE, drive.read_config())
        .await
        .map_err(|_| Error::Network)??;
    Ok(apply_backup(&app, backup, expected).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_uses_multipart_related_with_separate_metadata_and_json() {
        let metadata = json!({"name": "config.json", "parents": ["parent-id"]});
        let backup = Backup::new(&crate::settings::Settings::default());
        let (header, body) = multipart(&metadata, &backup).unwrap();
        let boundary = header.strip_prefix("multipart/related; boundary=").unwrap();
        let parts: Vec<_> = body.split(&format!("--{boundary}")).collect();
        assert_eq!(parts.len(), 4);
        let part_json = |part: &str| -> Value {
            serde_json::from_str(part.split_once("\r\n\r\n").unwrap().1.trim()).unwrap()
        };
        assert_eq!(part_json(parts[1]), metadata);
        assert_eq!(part_json(parts[2]), serde_json::to_value(backup).unwrap());
        assert_eq!(parts[3], "--\r\n");
    }
}
