//! Ponto Meu credentials stay in Windows Credential Manager. The in-memory
//! provider session is made only when the user connects or needs it.

use std::{sync::Arc, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, COOKIE, ORIGIN, REFERER};
use reqwest::{Client, RequestBuilder, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tokio::sync::Mutex;
use windows::Win32::Foundation::{FILETIME, SYSTEMTIME};
use windows::Win32::System::SystemInformation::GetSystemTime;
use windows::Win32::System::Time::{
    FileTimeToSystemTime, GetDynamicTimeZoneInformation, SystemTimeToFileTime, SystemTimeToTzSpecificLocalTimeEx,
    DYNAMIC_TIME_ZONE_INFORMATION,
};

use crate::secrets::{internal_entry, PONTO_CREDENTIAL_PARTS};

const KEY: &str = "ponto-meu-credential";
const APP: &str = "https://app.pontomeu.com";
const LOGIN: &str = "https://app.pontomeu.com/api/login";
const REGISTER: &str = "https://app.pontomeu.com/api/add-point-smart-point";
const REPORT: &str = "https://api.pontogo.com.br/get-detailed-journey-rule-report";
const EMPLOYEE_INFO: &str = "https://api.pontogo.com.br/get-employee-info";
const APP_EMPLOYEE_INFO: &str = "https://app.pontomeu.com/api/get-employee-info";
const SESSION_COOKIE: &str = "session_pontogo_cookie";
const PONTOGO_WEB_AUTHORIZATION: &str = "525927F1-2050-46D2-51FA-E6D83EF13502";
const REPORT_LIMIT: usize = 8 * 1024 * 1024;
const RESPONSE_LIMIT: usize = 256 * 1024;
const PHOTO_LIMIT: usize = 1024 * 1024;
const CREDENTIAL_CHUNK: usize = 2304;

const STORAGE: &str = "Não foi possível acessar as credenciais do Ponto Meu no Windows.";
const NOT_CONNECTED: &str = "Conecte sua conta do Ponto Meu nas configurações.";
const NETWORK: &str = "Não foi possível falar com o Ponto Meu. Confira sua conexão.";
const EXPIRED: &str = "A sessão do Ponto Meu expirou. Conecte sua conta novamente.";
const BAD_REPORT: &str = "O relatório do Ponto Meu não identificou suas batidas de hoje.";
const UNCERTAIN: &str = "Não foi possível confirmar o registro. Confira o Ponto Meu antes de tentar novamente.";

#[derive(Default)]
pub struct PontoState {
    session: Mutex<Option<Session>>,
    registering: Mutex<()>,
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PontoAccount {
    name: String,
    company: Option<String>,
    shift: Option<String>,
    period_of_work: Option<String>,
    journey_rule: Option<String>,
    need_picture: Option<bool>,
    need_location: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PontoStatus {
    account: PontoAccount,
    punches: Vec<String>,
    punch_details: Vec<PontoPunch>,
    worked: Option<String>,
    balance: Option<String>,
    shift: Option<String>,
}

#[derive(Serialize)]
struct PontoPunch {
    time: String,
    nsr: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PontoReceipt {
    nsr: String,
    local_date: String,
}

#[derive(Deserialize, PartialEq, Serialize)]
struct Credentials {
    email: String,
    password: String,
    account: PontoAccount,
    company_id: String,
    employee_id: String,
    cookie: String,
    user_id: Option<String>,
    period_date: Option<String>,
    authorization: Option<String>,
}

struct Session {
    http: Client,
    cookies: Arc<Jar>,
    company_id: String,
    employee_id: String,
    user_id: Option<String>,
    period_date: Option<String>,
    authorization: Option<String>,
    account: PontoAccount,
}

struct Reply {
    status: StatusCode,
    body: Value,
    complete: bool,
    authorization: Option<String>,
}

impl Reply {
    fn auth_rejected(&self) -> bool {
        matches!(self.status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
    }

    fn expired(&self) -> bool {
        self.auth_rejected()
            || ((!self.status.is_success() || self.rejected())
                && fields(&self.body, &["/code", "/error/code", "/data/code", "/data/error/code"])
                .and_then(Value::as_str)
                .is_some_and(|code| matches!(code, "SESSION_EXPIRED" | "TOKEN_EXPIRED" | "AUTH_EXPIRED")))
    }

    fn rejected(&self) -> bool {
        body_error(&self.body) || body_error(payload(&self.body))
    }
}

fn credential_manifest() -> Result<Option<(usize, usize)>, &'static str> {
    let entry = internal_entry(KEY).map_err(|_| STORAGE)?;
    match entry.get_secret() {
        Ok(value) => {
            let [bank, count] = value.as_slice() else { return Err(STORAGE) };
            let (bank, count) = (usize::from(*bank), usize::from(*count));
            let parts = PONTO_CREDENTIAL_PARTS.get(bank).ok_or(STORAGE)?;
            if count == 0 || count > parts.len() {
                return Err(STORAGE);
            }
            Ok(Some((bank, count)))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(STORAGE),
    }
}

async fn saved() -> Result<Option<Credentials>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some((bank, count)) = credential_manifest()? else { return Ok(None) };
        let mut bytes = Vec::new();
        for key in &PONTO_CREDENTIAL_PARTS[bank][..count] {
            let entry = internal_entry(key).map_err(|_| STORAGE)?;
            let part = entry.get_secret().map_err(|_| STORAGE)?;
            bytes.extend(part);
        }
        serde_json::from_slice(&bytes).map(Some).map_err(|_| STORAGE)
    }).await.map_err(|_| STORAGE)?.map_err(str::to_owned)
}

fn clear_parts(bank: usize) -> Result<(), &'static str> {
    let mut result = Ok(());
    for key in PONTO_CREDENTIAL_PARTS[bank] {
        if crate::secrets::set_internal(key, "").is_err() {
            result = Err(STORAGE);
        }
    }
    result
}

async fn save(credentials: &Credentials) -> Result<(), String> {
    let value = serde_json::to_vec(credentials).map_err(|_| STORAGE)?;
    tauri::async_runtime::spawn_blocking(move || {
        // Write into the inactive bank and commit last so interrupted saves
        // leave the previous credentials intact.
        let previous = credential_manifest()?;
        let bank = previous.map_or(0, |(bank, _)| 1 - bank);
        let keys = &PONTO_CREDENTIAL_PARTS[bank];
        let count = value.len().div_ceil(CREDENTIAL_CHUNK);
        if count == 0 || count > keys.len() {
            return Err(STORAGE);
        }
        let written = (|| {
            for (key, part) in keys.iter().zip(value.chunks(CREDENTIAL_CHUNK)) {
                internal_entry(key).map_err(|_| STORAGE)?.set_secret(part).map_err(|_| STORAGE)?;
            }
            internal_entry(KEY).map_err(|_| STORAGE)?
                .set_secret(&[bank as u8, count as u8]).map_err(|_| STORAGE)
        })();
        if written.is_ok() {
            if let Some((old, _)) = previous {
                let _ = clear_parts(old);
            }
        } else {
            let _ = clear_parts(bank);
        }
        written
    }).await.map_err(|_| STORAGE)?.map_err(str::to_owned)
}

async fn send(request: RequestBuilder, limit: usize) -> Result<Reply, ()> {
    let response = request.send().await.map_err(|_| ())?;
    let status = response.status();
    let authorization = response.headers().get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 8192)
        .map(str::to_owned);
    let received = crate::net::read_capped(response, limit).await;
    let complete = received.is_ok();
    let body = received.ok().and_then(|buffer| serde_json::from_slice(&buffer).ok()).unwrap_or(Value::Null);
    Ok(Reply { status, body, complete, authorization })
}

fn body_error(value: &Value) -> bool {
    value["success"] == false || value["ok"] == false
        || value["status"].as_u64().is_some_and(|status| status >= 400)
        || value["status"].as_str().is_some_and(|status| matches!(status, "error" | "failed"))
        || ["error", "errors"].iter().any(|key| match value.get(*key) {
            Some(Value::Bool(flag)) => *flag,
            Some(Value::String(error)) => !error.trim().is_empty(),
            Some(Value::Number(error)) => error.as_i64().is_some_and(|code| code != 0),
            Some(Value::Array(errors)) => !errors.is_empty(),
            Some(Value::Object(error)) => !error.is_empty(),
            _ => false,
        })
}

fn payload(body: &Value) -> &Value {
    fields(body, &["/data", "/result"]).filter(|data| data.is_object() || data.is_array()).unwrap_or(body)
}

fn fields<'a>(value: &'a Value, paths: &[&str]) -> Option<&'a Value> {
    paths.iter().find_map(|path| value.pointer(path).filter(|value| !value.is_null()))
}

fn text(value: &Value) -> Option<String> {
    let value = value.as_str()?.trim();
    (!value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)).then(|| value.to_owned())
}

fn identifier(value: &Value) -> Option<String> {
    let result = if value.is_u64() { value.as_u64()?.to_string() } else { text(value)? };
    (!result.is_empty() && result.len() <= 128
        && result.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
        .then_some(result)
}

fn field_text(value: &Value, paths: &[&str]) -> Option<String> {
    paths.iter().find_map(|path| value.pointer(path).and_then(text))
}

fn field_id(value: &Value, paths: &[&str]) -> Option<String> {
    paths.iter().find_map(|path| value.pointer(path).and_then(identifier))
}

fn email_name(email: &str) -> &str {
    email.split_once('@').map(|(prefix, _)| prefix).filter(|prefix| !prefix.is_empty()).unwrap_or(email)
}

impl Session {
    fn client() -> Result<(Client, Arc<Jar>), String> {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(ORIGIN, HeaderValue::from_static(APP));
        headers.insert(REFERER, HeaderValue::from_static("https://app.pontomeu.com/"));
        let cookies = Arc::new(Jar::default());
        let http = Client::builder()
            .cookie_provider(cookies.clone())
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(12))
            .build().map_err(|_| NETWORK)?;
        Ok((http, cookies))
    }

    fn restore(credentials: &Credentials) -> Result<Self, String> {
        let (http, cookies) = Self::client()?;
        let origin = Url::parse(REGISTER).map_err(|_| STORAGE)?;
        for pair in credentials.cookie.split(';').map(str::trim) {
            cookies.add_cookie_str(&format!("{pair}; Secure; Path={}", origin.path()), &origin);
        }
        let session = Self {
            http, cookies, company_id: credentials.company_id.clone(),
            employee_id: credentials.employee_id.clone(), user_id: credentials.user_id.clone(),
            period_date: credentials.period_date.clone(), authorization: credentials.authorization.clone(),
            account: credentials.account.clone(),
        };
        if session.app_cookie().is_none() {
            return Err(STORAGE.into());
        }
        Ok(session)
    }

    fn credentials(&self, email: String, password: String) -> Result<Credentials, String> {
        let cookie = self.app_cookie().and_then(|cookie| cookie.to_str().ok().map(str::to_owned))
            .ok_or("O Ponto Meu não retornou uma sessão utilizável.")?;
        Ok(Credentials {
            email, password, account: self.account.clone(), company_id: self.company_id.clone(),
            employee_id: self.employee_id.clone(), user_id: self.user_id.clone(),
            period_date: self.period_date.clone(), authorization: self.authorization.clone(), cookie,
        })
    }

    async fn login(email: &str, password: &str) -> Result<Self, String> {
        let (http, cookies) = Self::client()?;
        let reply = send(http.post(LOGIN).json(&json!({"email": email, "password": password})), RESPONSE_LIMIT)
            .await.map_err(|_| NETWORK)?;
        if reply.status.is_server_error() {
            return Err(NETWORK.into());
        }
        if !reply.status.is_success() || reply.rejected() {
            return Err("O Ponto Meu recusou o acesso. Confira o e-mail e a senha.".into());
        }
        let data = payload(&reply.body);
        let invalid = "O Ponto Meu não retornou os dados do colaborador.";
        let id = |paths: &[&str]| field_id(data, paths).or_else(|| field_id(&reply.body, paths));
        let text = |paths: &[&str]| field_text(data, paths).or_else(|| field_text(&reply.body, paths));
        let company_id = id(&[
            "/user/companyId", "/companyId", "/company/id", "/employee/companyId", "/employee/company/id", "/user/company/id",
        ]).ok_or(invalid)?;
        let employee_id = id(&[
            "/user/employeeId", "/employeeId", "/employee/id", "/user/employee/id", "/collaborator/id", "/user/id",
        ]).ok_or(invalid)?;
        let user_id = id(&["/user/userId", "/userId", "/user/id", "/employee/userId"]);
        let name = text(&[
            "/employee/name", "/employee/fullName", "/user/employee/name", "/collaborator/name", "/user/name", "/user/fullName", "/name",
        ]).unwrap_or_else(|| email_name(email).to_owned());
        let company = text(&[
            "/user/companyData/name", "/user/companyData/razaoSocial", "/companyData/name", "/companyData/razaoSocial",
            "/company/name", "/company/tradeName", "/companyName", "/employee/company/name", "/user/company/name",
        ]);
        let authorization = reply.authorization.or_else(|| text(&[
            "/authorization", "/Authorization", "/headers/authorization", "/headers/Authorization",
        ]))
            .filter(|value| HeaderValue::from_str(value).is_ok());
        Ok(Self {
            http, cookies, company_id, employee_id, user_id, period_date: None, authorization,
            account: PontoAccount { name, company, ..Default::default() },
        })
    }

    fn app_cookie(&self) -> Option<HeaderValue> {
        self.cookies.cookies(&Url::parse(REGISTER).ok()?)
    }

    fn authorize_lookup(&self, request: RequestBuilder) -> RequestBuilder {
        let mut authorization = self.authorization.as_deref()
            .and_then(|value| HeaderValue::from_str(value).ok())
            .unwrap_or_else(|| HeaderValue::from_static(PONTOGO_WEB_AUTHORIZATION));
        authorization.set_sensitive(true);
        let request = request.header(AUTHORIZATION, authorization);
        let cookie = self.app_cookie().and_then(|cookie| {
            let pair = cookie.to_str().ok()?.split(';').map(str::trim).find(|pair| {
                pair.split_once('=').is_some_and(|(name, _)| name == SESSION_COOKIE)
            })?;
            let mut header = HeaderValue::from_str(pair).ok()?;
            header.set_sensitive(true);
            Some(header)
        });
        match cookie {
            Some(cookie) => request.header(COOKIE, cookie),
            None => request,
        }
    }

    async fn profile(&self) -> Result<Reply, String> {
        let request = |endpoint| self.authorize_lookup(self.http.get(endpoint).query(&[
            ("company-token-pg", self.company_id.as_str()),
            ("employee-token-pg", self.employee_id.as_str()),
        ]));
        let reply = send(request(EMPLOYEE_INFO), RESPONSE_LIMIT).await.map_err(|_| NETWORK)?;
        if reply.status == StatusCode::NOT_FOUND {
            return send(request(APP_EMPLOYEE_INFO), RESPONSE_LIMIT).await.map_err(|_| NETWORK.into());
        }
        Ok(reply)
    }

    async fn report(&self, day: &str) -> Result<Reply, String> {
        let request = self.http.get(REPORT).query(&[
            ("company-token-pg", self.company_id.as_str()),
            ("filterByEmployeeId", self.employee_id.as_str()),
            ("initialDate", day), ("endDate", day),
        ]);
        send(self.authorize_lookup(request), REPORT_LIMIT).await.map_err(|_| NETWORK.into())
    }

    async fn register(&self, body: &Value) -> Result<Reply, String> {
        let request = self.http.post(REGISTER).query(&[
            ("companyId", self.company_id.as_str()), ("employeeId", self.employee_id.as_str()),
        ]).json(body);
        send(request, RESPONSE_LIMIT).await.map_err(|_| UNCERTAIN.into())
    }
}

async fn renew_session(previous: &Session, credentials: &Credentials) -> Result<Session, String> {
    let mut session = Session::login(&credentials.email, &credentials.password).await?;
    if session.company_id != previous.company_id || session.employee_id != previous.employee_id
        || matches!((&session.user_id, &previous.user_id), (Some(current), Some(old)) if current != old)
    {
        return Err("A conta do Ponto Meu mudou. Conecte sua conta novamente nas configurações.".into());
    }
    let login_account = session.account;
    session.account = previous.account.clone();
    if login_account.name != email_name(&credentials.email) {
        session.account.name = login_account.name;
    }
    if login_account.company.is_some() {
        session.account.company = login_account.company;
    }
    session.user_id = session.user_id.or_else(|| previous.user_id.clone());
    session.period_date.clone_from(&previous.period_date);
    Ok(session)
}

async fn save_session(session: &Session, credentials: &mut Credentials) -> Result<(), String> {
    let updated = session.credentials(credentials.email.clone(), credentials.password.clone())?;
    if updated != *credentials {
        save(&updated).await?;
        *credentials = updated;
    }
    Ok(())
}

async fn connected(session: &mut Option<Session>) -> Result<&mut Session, String> {
    if session.is_none() {
        let credentials = saved().await?.ok_or(NOT_CONNECTED)?;
        *session = Some(Session::restore(&credentials)?);
    }
    session.as_mut().ok_or_else(|| NOT_CONNECTED.into())
}

fn authorized(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label {
        Ok(())
    } else {
        Err("Esta janela não tem acesso ao Ponto Meu.".into())
    }
}

fn account_changed(app: &AppHandle) {
    let _ = app.emit("ponto-account-changed", ());
}

#[tauri::command]
pub async fn ponto_account(window: WebviewWindow, state: State<'_, PontoState>) -> Result<Option<PontoAccount>, String> {
    if window.label() != crate::island::WINDOW_LABEL {
        authorized(&window, crate::HUB_LABEL)?;
    }
    let _active = state.session.lock().await;
    let day = LocalTime::now().ok().map(|local| local.day());
    Ok(saved().await?.map(|credentials| {
        account_for_day(&credentials.account, credentials.period_date.as_deref(), day.as_deref())
    }))
}

#[tauri::command]
pub async fn ponto_login(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, PontoState>,
    email: String,
    password: String,
) -> Result<PontoAccount, String> {
    authorized(&window, crate::HUB_LABEL)?;
    let email = email.trim();
    if !email.contains('@') || email.len() > 320 || email.chars().any(char::is_whitespace)
        || password.is_empty() || password.len() > 512
    {
        return Err("Informe o e-mail e a senha do Ponto Meu.".into());
    }
    let mut active = state.session.lock().await;
    let mut session = Session::login(email, &password).await?;
    let credentials = session.credentials(email.into(), password)?;
    let today = LocalTime::now().ok();
    let _ = refresh_profile(&mut session, &credentials, today.as_ref()).await;
    let account = session.account.clone();
    save(&session.credentials(credentials.email, credentials.password)?).await?;
    *active = Some(session);
    drop(active);
    account_changed(&app);
    Ok(account)
}

#[tauri::command]
pub async fn ponto_disconnect(app: AppHandle, window: WebviewWindow, state: State<'_, PontoState>) -> Result<(), String> {
    authorized(&window, crate::HUB_LABEL)?;
    let mut active = state.session.lock().await;
    let cleanup = tauri::async_runtime::spawn_blocking(|| {
        crate::secrets::set_internal(KEY, "").map_err(|_| STORAGE)?;
        Ok::<_, &'static str>(clear_parts(0).and(clear_parts(1)))
    }).await.map_err(|_| STORAGE)??;
    *active = None;
    drop(active);
    account_changed(&app);
    cleanup.map_err(str::to_owned)
}

struct LocalTime {
    local: SYSTEMTIME,
    offset_minutes: i64,
}

fn windows_local_time(utc: &SYSTEMTIME) -> Option<SYSTEMTIME> {
    let mut zone = DYNAMIC_TIME_ZONE_INFORMATION::default();
    let mut local = SYSTEMTIME::default();
    if unsafe { GetDynamicTimeZoneInformation(&mut zone) } == u32::MAX {
        return None;
    }
    unsafe { SystemTimeToTzSpecificLocalTimeEx(Some(&zone), utc, &mut local) }.ok()?;
    Some(local)
}

impl LocalTime {
    fn now() -> Result<Self, String> {
        fn ticks(time: &SYSTEMTIME) -> Option<i64> {
            let mut file = FILETIME::default();
            unsafe { SystemTimeToFileTime(time, &mut file) }.ok()?;
            Some(((u64::from(file.dwHighDateTime) << 32) | u64::from(file.dwLowDateTime)) as i64)
        }
        let error = "Não foi possível obter a data e o fuso horário do Windows.";
        let utc = unsafe { GetSystemTime() };
        let local = windows_local_time(&utc).ok_or(error)?;
        let offset_minutes = (ticks(&local).ok_or(error)? - ticks(&utc).ok_or(error)?) / 600_000_000;
        Ok(Self { local, offset_minutes })
    }

    fn day(&self) -> String {
        let t = self.local;
        format!("{:02}/{:02}/{:04}", t.wDay, t.wMonth, t.wYear)
    }

    fn timestamp(&self) -> String {
        let t = self.local;
        let offset = self.offset_minutes.unsigned_abs();
        let sign = if self.offset_minutes < 0 { '-' } else { '+' };
        format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}{sign}{:02}:{:02}",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds, offset / 60, offset % 60)
    }
}

fn account_for_day(account: &PontoAccount, period_date: Option<&str>, today: Option<&str>) -> PontoAccount {
    let mut account = account.clone();
    if today.is_none() || period_date != today {
        account.period_of_work = None;
    }
    account
}

fn weekday_named(value: &str, weekday: u16) -> bool {
    const DAYS: [&[&str]; 7] = [
        &["0", "7", "sun", "sunday", "dom", "domingo"],
        &["1", "mon", "monday", "seg", "segunda", "segunda-feira"],
        &["2", "tue", "tuesday", "ter", "terça", "terca", "terça-feira", "terca-feira"],
        &["3", "wed", "wednesday", "qua", "quarta", "quarta-feira"],
        &["4", "thu", "thursday", "qui", "quinta", "quinta-feira"],
        &["5", "fri", "friday", "sex", "sexta", "sexta-feira"],
        &["6", "sat", "saturday", "sáb", "sab", "sábado", "sabado"],
    ];
    DAYS.get(usize::from(weekday)).is_some_and(|names| names.contains(&value.trim().to_lowercase().as_str()))
}

fn period_for_weekday(work_days: &Value, weekday: u16) -> Option<String> {
    let row = if let Some(days) = work_days.as_object() {
        days.iter().find_map(|(day, value)| weekday_named(day, weekday).then_some(value))?
    } else {
        work_days.as_array()?.iter().find(|row| {
            fields(row, &["/dayOfWeek", "/weekday", "/weekDay", "/day", "/name"]).is_some_and(|day| {
                day.as_str().is_some_and(|day| weekday_named(day, weekday))
                    || day.as_u64().is_some_and(|day| day <= 7 && day % 7 == u64::from(weekday))
            })
        })?
    };
    field_text(row, &["/periodOfWork"]).or_else(|| text(row))
}

fn apply_employee_info(session: &mut Session, body: &Value, today: Option<&LocalTime>) {
    let data = payload(body);
    let value = |paths: &[&str]| fields(data, paths).or_else(|| fields(body, paths));
    let owner = value(&["/employee/employeeId", "/employee/id", "/employeeId"]).and_then(identifier);
    if owner.as_deref().is_some_and(|id| id != session.employee_id.as_str()) {
        return;
    }
    let employee = value(&["/employee"]).unwrap_or(data);
    let name = field_text(employee, &["/name", "/fullName"]).or_else(|| {
        let first = field_text(employee, &["/firstName"]);
        let last = field_text(employee, &["/lastName"]);
        match (first, last) {
            (Some(first), Some(last)) => Some(format!("{first} {last}")),
            (first, last) => first.or(last),
        }
    });
    let shift = value(&["/shift", "/employee/shift"]);
    let journey = value(&["/journeyRule", "/employee/journeyRule"]);
    let point = journey.and_then(|rule| rule.get("point")).filter(|point| point.is_object())
        .or_else(|| value(&["/point", "/employee/point"]));
    if name.is_none() && shift.is_none() && journey.is_none() && point.is_none() {
        return;
    }
    if let Some(name) = name {
        session.account.name = name;
    }
    session.account.shift = shift.and_then(|shift| field_text(shift, &["/name"]));
    session.account.period_of_work = today.and_then(|today| {
        period_for_weekday(shift?.get("workDays")?, today.local.wDayOfWeek)
    });
    session.period_date = today.filter(|_| session.account.period_of_work.is_some()).map(LocalTime::day);
    session.account.journey_rule = journey.and_then(|rule| field_text(rule, &["/name"]));
    session.account.need_picture = point.and_then(|point| point["needPicture"].as_bool());
    session.account.need_location = point.and_then(|point| point["needLocation"].as_bool());
}

async fn refresh_profile(session: &mut Session, credentials: &Credentials, today: Option<&LocalTime>) -> Result<(), String> {
    let Ok(mut reply) = session.profile().await else { return Ok(()) };
    if reply.expired() {
        let renewed = renew_session(session, credentials).await?;
        if renewed.app_cookie().is_none() {
            return Err(EXPIRED.into());
        }
        *session = renewed;
        let Ok(retried) = session.profile().await else { return Ok(()) };
        reply = retried;
    }
    if reply.expired() {
        return Err("O Ponto Meu não autorizou a consulta do perfil do colaborador.".into());
    }
    if reply.status.is_success() && !reply.rejected() {
        apply_employee_info(session, &reply.body, today);
    }
    Ok(())
}

type ReportDate = (u16, u16, u16);
const EMPLOYEE_GROUPS: &[&str] = &["employees", "collaborators"];
const DAY_GROUPS: &[&str] = &["lines", "days", "journeys"];
const RECORD_GROUPS: &[&str] = &["punches", "points", "originalPoints", "clocks", "entries", "records", "pointRecords", "timeEntries", "markings"];
const REPORT_WRAPPERS: &[&str] = &["data", "result", "report", "reports", "items", "rows"];

fn report_date(stamp: &str) -> Option<ReportDate> {
    report_date_prefix(stamp.trim()).map(|(date, _)| date)
}

fn report_date_prefix(stamp: &str) -> Option<(ReportDate, usize)> {
    let bytes = stamp.as_bytes();
    let (year, month, day, len) = match bytes {
        [_, _, _, _, b'-', _, _, b'-', ..] => (stamp.get(..4)?, stamp.get(5..7)?, stamp.get(8..10)?, 10),
        [_, _, b'/', _, _, b'/', ..] => {
            let len = if matches!(bytes.get(8).copied(), None | Some(b'T' | b' ')) { 8 } else { 10 };
            (stamp.get(6..len)?, stamp.get(3..5)?, stamp.get(..2)?, len)
        }
        _ => return None,
    };
    if !matches!(bytes.get(len).copied(), None | Some(b'T' | b' ')) {
        return None;
    }
    let year_number: u16 = year.parse().ok()?;
    let year_number = if year.len() == 2 { 2000 + year_number } else { year_number };
    let date = (year_number, month.parse().ok()?, day.parse().ok()?);
    (date.0 != 0 && (1..=12).contains(&date.1) && (1..=31).contains(&date.2)).then_some((date, len))
}

fn local_report_stamp(date: ReportDate, clock: (u16, u16), offset: i64) -> Option<(ReportDate, (u16, u16))> {
    let time = SYSTEMTIME {
        wYear: date.0, wMonth: date.1, wDay: date.2,
        wHour: clock.0, wMinute: clock.1, ..Default::default()
    };
    let mut file = FILETIME::default();
    unsafe { SystemTimeToFileTime(&time, &mut file) }.ok()?;
    let ticks = (i64::from(file.dwHighDateTime) << 32) | i64::from(file.dwLowDateTime);
    let utc_ticks = u64::try_from(ticks.checked_sub(offset * 600_000_000)?).ok()?;
    let file = FILETIME { dwLowDateTime: utc_ticks as u32, dwHighDateTime: (utc_ticks >> 32) as u32 };
    let mut utc = SYSTEMTIME::default();
    unsafe { FileTimeToSystemTime(&file, &mut utc) }.ok()?;
    let local = windows_local_time(&utc)?;
    Some(((local.wYear, local.wMonth, local.wDay), (local.wHour, local.wMinute)))
}

fn report_stamp(stamp: &str) -> Option<(Option<ReportDate>, Option<(u16, u16)>)> {
    report_clock_stamp(stamp, true)
}

fn report_clock_stamp(stamp: &str, convert_offset: bool) -> Option<(Option<ReportDate>, Option<(u16, u16)>)> {
    let stamp = stamp.trim();
    let prefix = report_date_prefix(stamp);
    let date = prefix.map(|(date, _)| date);
    let clock = if let Some((_, len)) = prefix {
        let Some(clock) = stamp.get(len + 1..) else { return Some((date, None)) };
        clock.trim_start()
    } else {
        stamp
    };
    let Some((hour, remaining)) = clock.split_once(':') else { return date.map(|date| (Some(date), None)) };
    let hour: u16 = hour.parse().ok()?;
    let minute: u16 = remaining.get(..2)?.parse().ok()?;
    if hour >= 24 || minute >= 60 {
        return None;
    }
    if !convert_offset {
        return Some((date, Some((hour, minute))));
    }
    let offset = if clock.ends_with('Z') {
        Some(0)
    } else if let Some(index) = remaining.find(['+', '-']) {
        let (sign, offset) = remaining[index..].split_at(1);
        let (hours, minutes) = offset.split_once(':')?;
        let hours: i64 = hours.parse().ok()?;
        let minutes: i64 = minutes.parse().ok()?;
        if !(0..24).contains(&hours) || !(0..60).contains(&minutes) {
            return None;
        }
        Some((if sign == "-" { -1 } else { 1 }) * (hours * 60 + minutes))
    } else {
        None
    };
    match (date, offset) {
        (Some(date), Some(offset)) => local_report_stamp(date, (hour, minute), offset)
            .map(|(date, clock)| (Some(date), Some(clock))),
        _ => Some((date, Some((hour, minute)))),
    }
}

fn report_mark(value: &Value) -> (Option<ReportDate>, Option<(u16, u16)>) {
    if let Some(stamp) = value.as_str() {
        return report_stamp(stamp).unwrap_or_default();
    }
    let clocks = ["time", "hour"].map(|key| value[key].as_str().and_then(report_stamp));
    let explicit_clock = clocks.into_iter().flatten().find(|(_, clock)| clock.is_some());
    if let Some(local) = value.get("localDate").filter(|local| !local.is_null()) {
        // PontoGO labels the wall-clock timestamp with Z; it is already local.
        let Some((date, clock)) = local.as_str().and_then(|stamp| report_clock_stamp(stamp, false)) else {
            return (None, None);
        };
        return (date, clock.or_else(|| explicit_clock.and_then(|(_, clock)| clock)));
    }

    let date_field = value.get("date").filter(|field| !field.is_null());
    let parsed_date = date_field.and_then(Value::as_str).and_then(report_stamp);
    if date_field.is_some() && parsed_date.is_none() {
        return (None, None);
    }
    let date = if matches!(explicit_clock, Some((None, Some(_)))) {
        // If time is separate, a midnight ISO timestamp can encode only the
        // business day. Keep its calendar date before applying any UTC offset.
        date_field.and_then(Value::as_str).and_then(report_date)
    } else {
        explicit_clock.and_then(|(date, _)| date).or_else(|| parsed_date.and_then(|(date, _)| date))
    };
    let clock = explicit_clock.and_then(|(_, clock)| clock)
        .or_else(|| parsed_date.and_then(|(_, clock)| clock));
    (date, clock)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReportPart { Envelope, Employees, Days, Marks }

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReportDay { Request, Required, Today }

const REPORT_EMPLOYEE_ID: &[&str] = &[
    "/employeeId", "/employee/id", "/employee/employeeId", "/employee/_id", "/collaboratorId", "/collaborator/id", "/user/id",
];

fn report_owner(value: &Value, contextual_id: bool) -> Option<String> {
    field_id(value, REPORT_EMPLOYEE_ID)
        .or_else(|| if contextual_id { field_id(value, &["/id"]) } else { None })
}

fn employee_id_is_contextual(value: &Value, part: ReportPart) -> bool {
    part == ReportPart::Employees || (part == ReportPart::Envelope
        && [DAY_GROUPS, RECORD_GROUPS].into_iter().flatten().any(|key| value.get(*key).is_some()))
}

fn report_mentions_employee(value: &Value, part: ReportPart) -> bool {
    if let Some(items) = value.as_array() {
        return items.iter().any(|item| report_mentions_employee(item, part));
    }
    let contextual_id = employee_id_is_contextual(value, part)
        || (part == ReportPart::Marks && DAY_GROUPS.iter().any(|key| value.get(*key).is_some()));
    let employee_map = part == ReportPart::Employees
        && ![DAY_GROUPS, RECORD_GROUPS, REPORT_WRAPPERS].into_iter().flatten().any(|key| value.get(*key).is_some())
        && value.as_object().is_some_and(|object| object.values().any(|child| child.is_object() || child.is_array()));
    employee_map || report_owner(value, contextual_id).is_some()
        || fields(value, REPORT_EMPLOYEE_ID).is_some()
        || value.as_object().is_some_and(|object| object.iter().any(|(key, child)| {
            let key = key.as_str();
            let kind = if EMPLOYEE_GROUPS.contains(&key) {
                ReportPart::Employees
            } else if DAY_GROUPS.contains(&key) {
                ReportPart::Days
            } else if RECORD_GROUPS.contains(&key) || (part == ReportPart::Days && report_date(key).is_some()) {
                ReportPart::Marks
            } else if REPORT_WRAPPERS.contains(&key) {
                ReportPart::Envelope
            } else {
                return false;
            };
            report_mentions_employee(child, kind)
        }))
}

fn filtered_mark(value: &Value) -> bool {
    ![EMPLOYEE_GROUPS, DAY_GROUPS, RECORD_GROUPS, REPORT_WRAPPERS].into_iter().flatten()
        .any(|key| value.get(*key).is_some())
        && report_mark(value).1.is_some()
}

fn filtered_marks(value: &Value) -> bool {
    value.as_array().map_or_else(|| filtered_mark(value), |marks| marks.iter().all(filtered_mark))
}

fn report_records(value: &Value) -> Option<&Value> {
    let groups = RECORD_GROUPS.iter().filter_map(|key| value.get(*key).filter(|group| !group.is_null()));
    groups.clone().find(|value| !value.as_array().is_some_and(Vec::is_empty)).or_else(|| groups.last())
}

fn filtered_mark_groups(value: &Value) -> bool {
    report_records(value).is_some_and(filtered_marks)
}

fn filtered_day_row(value: &Value) -> bool {
    fields(value, &["/localDate", "/date", "/workDate", "/day"])
        .and_then(Value::as_str).and_then(report_date).is_some()
        && filtered_mark_groups(value)
        && !EMPLOYEE_GROUPS.iter().any(|key| value.get(*key).is_some())
}

fn filtered_days(value: &Value) -> bool {
    if let Some(days) = value.as_array() {
        return days.iter().all(filtered_day_row);
    }
    filtered_day_row(value) || value.as_object().is_some_and(|days| days.iter().all(|(date, row)| {
        report_date(date).is_some() && (filtered_marks(row) || filtered_mark_groups(row))
    }))
}

fn filtered_report(value: &Value) -> Option<(&Value, ReportPart)> {
    if let Some(items) = value.as_array() {
        return if items.iter().all(filtered_mark) {
            Some((value, ReportPart::Marks))
        } else if items.iter().all(filtered_day_row) {
            Some((value, ReportPart::Days))
        } else if let [single] = items.as_slice() {
            filtered_report(single)
        } else if let Some(first) = items.first().filter(|row| row.get("lines").is_some()) {
            // This endpoint was filtered by employee. Only use the first row of
            // the provider's format when no employee ID was supplied anywhere.
            filtered_report(first)
        } else {
            None
        };
    }
    if let Some(group) = EMPLOYEE_GROUPS.iter().find_map(|key| value.get(*key)) {
        return if let Some(items) = group.as_array() {
            let [single] = items.as_slice() else { return None };
            filtered_report(single)
        } else {
            filtered_report(group)
        };
    }
    if DAY_GROUPS.iter().any(|key| value.get(*key).is_some()) {
        return DAY_GROUPS.iter().filter_map(|key| value.get(*key)).all(filtered_days)
            .then_some((value, ReportPart::Envelope));
    }
    if filtered_mark_groups(value) {
        return Some((value, ReportPart::Envelope));
    }
    if filtered_mark(value) {
        return Some((value, ReportPart::Marks));
    }
    REPORT_WRAPPERS.iter().filter_map(|key| value.get(*key)).find_map(filtered_report)
}

struct ReportSelection<'a> {
    employee_id: &'a str,
    today: ReportDate,
    punches: Vec<PontoPunch>,
    bank_balance: Option<String>,
    summaries: Vec<&'a Value>,
    recognized: bool,
    malformed: bool,
}

impl<'a> ReportSelection<'a> {
    fn collect(&mut self, value: &'a Value, part: ReportPart, inherited_owner: bool, day: ReportDay) {
        if let Some(items) = value.as_array() {
            if items.is_empty() {
                if part == ReportPart::Marks && day == ReportDay::Required {
                    self.malformed |= inherited_owner;
                } else {
                    self.recognized |= inherited_owner || matches!(part, ReportPart::Envelope | ReportPart::Employees);
                }
            } else if !inherited_owner && matches!(part, ReportPart::Envelope | ReportPart::Employees)
                && items.iter().all(|item| {
                    report_owner(item, employee_id_is_contextual(item, part))
                        .is_some_and(|owner| owner.as_str() != self.employee_id)
                })
            {
                // Some company reports omit employees with no marks. All rows
                // must identify a different employee before accepting this case.
                self.recognized = true;
            }
            for item in items {
                self.collect(item, part, inherited_owner, day);
            }
            return;
        }

        let grouped = DAY_GROUPS.iter().any(|key| value.get(*key).is_some());
        let contextual_id = part == ReportPart::Employees || (!inherited_owner && employee_id_is_contextual(value, part));
        let owner = report_owner(value, contextual_id);
        let owned = match owner.as_deref() {
            Some(id) if id == self.employee_id => true,
            Some(_) => return,
            None => inherited_owner,
        };
        if part == ReportPart::Employees && !owned {
            if let Some(employee) = value.get(self.employee_id) {
                self.collect(employee, ReportPart::Envelope, true, day);
            } else if let Some(group) = REPORT_WRAPPERS.iter().find_map(|key| value.get(*key)) {
                self.collect(group, ReportPart::Employees, false, day);
            } else if value.as_object().is_some_and(|employees| employees.iter().all(|(key, employee)| {
                !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                    && (employee.is_object() || employee.is_array())
            })) {
                self.recognized = true;
            }
            return;
        }

        let nested = grouped || [EMPLOYEE_GROUPS, RECORD_GROUPS, REPORT_WRAPPERS].into_iter().flatten()
            .any(|key| value.get(*key).is_some_and(|child| child.is_array() || child.is_object()));
        if part == ReportPart::Marks && !nested {
            if owned {
                let (date, clock) = report_mark(value);
                if date.is_some_and(|date| date != self.today) {
                    self.recognized = true;
                } else if day == ReportDay::Required && date.is_none() {
                    self.malformed = true;
                } else if let Some((hour, minute)) = clock {
                    self.recognized = true;
                    self.punches.push(PontoPunch {
                        time: format!("{hour:02}:{minute:02}"),
                        nsr: field_id(value, RECEIPT_NSR),
                    });
                } else {
                    self.malformed = true;
                }
            }
            return;
        }

        let date_field = fields(value, &["/localDate", "/date", "/workDate"])
            .or_else(|| (day == ReportDay::Required).then(|| fields(value, &["/day"])).flatten());
        let date = date_field.and_then(Value::as_str).and_then(report_date);
        let day = match date {
            Some(date) if date != self.today => {
                self.recognized |= owned;
                return;
            }
            Some(_) => ReportDay::Today,
            None if date_field.is_some_and(|field| day == ReportDay::Required || field.as_str() != Some("")) => {
                self.malformed |= owned;
                return;
            }
            None => day,
        };

        if part == ReportPart::Days && date.is_none() {
            if let Some(days) = value.as_object() {
                for (key, row) in days {
                    match report_date(key) {
                        Some(date) if date == self.today => self.collect(row, ReportPart::Marks, owned, ReportDay::Today),
                        Some(_) => self.recognized |= owned,
                        None => (),
                    }
                }
                if days.keys().any(|key| report_date(key).is_some()) {
                    return;
                }
                self.recognized |= owned && days.is_empty();
            }
        }

        if owned && (day == ReportDay::Today || (day == ReportDay::Request && !grouped)) {
            self.summaries.push(value);
        }
        if owned && matches!(part, ReportPart::Envelope | ReportPart::Employees) {
            self.bank_balance = self.bank_balance.take().or_else(|| {
                field_text(value, &["/bankOfHoursAndVigency/after", "/totals/totalOfTotals/bankOfHours"])
            });
        }
        for key in EMPLOYEE_GROUPS {
            if let Some(group) = value.get(*key) {
                self.collect(group, ReportPart::Employees, false, day);
            }
        }
        for key in DAY_GROUPS {
            if let Some(group) = value.get(*key) {
                self.collect(group, ReportPart::Days, owned, ReportDay::Required);
            }
        }
        if !grouped || day == ReportDay::Today {
            if let Some(group) = report_records(value) {
                self.collect(group, ReportPart::Marks, owned, day);
            }
        }
        for key in REPORT_WRAPPERS {
            if let Some(group) = value.get(*key) {
                self.collect(group, ReportPart::Envelope, owned, day);
            }
        }
    }
}

fn duration(value: &Value, display: &[&str], minutes: &[&str]) -> Option<String> {
    field_text(value, display).or_else(|| {
        let minutes = minutes.iter().find_map(|path| value.pointer(path).and_then(Value::as_i64))?;
        let sign = if minutes < 0 { "-" } else { "" };
        let magnitude = minutes.unsigned_abs();
        Some(format!("{sign}{:02}:{:02}", magnitude / 60, magnitude % 60))
    })
}

fn make_status(body: &Value, session: &Session, today: &str) -> Result<PontoStatus, String> {
    let mut selection = ReportSelection {
        employee_id: &session.employee_id, today: report_date(today).ok_or(BAD_REPORT)?,
        punches: Vec::new(), bank_balance: None, summaries: Vec::new(), recognized: false, malformed: false,
    };
    // Only the filtered endpoint can supply ownerless records. Infer ownership
    // for an unambiguous flat report or a single employee, never across IDs.
    let scoped = (!report_mentions_employee(body, ReportPart::Envelope)).then(|| filtered_report(body)).flatten();
    match scoped {
        Some((value, ReportPart::Days)) => selection.collect(value, ReportPart::Days, true, ReportDay::Required),
        Some((value, part)) => selection.collect(value, part, true, ReportDay::Request),
        None => selection.collect(body, ReportPart::Envelope, false, ReportDay::Request),
    }
    if !selection.recognized || selection.malformed {
        return Err(BAD_REPORT.into());
    }
    let account = account_for_day(&session.account, session.period_date.as_deref(), Some(today));
    let mut status = PontoStatus {
        shift: account.shift.clone(), account,
        punches: selection.punches.iter().map(|punch| punch.time.clone()).collect(),
        punch_details: selection.punches, worked: None, balance: selection.bank_balance,
    };
    for row in selection.summaries {
        status.worked = status.worked.or_else(|| duration(row, &["/worked", "/workedHours", "/totalWorked"], &["/workedMinutes", "/totalWorkedMinutes"]));
        status.balance = status.balance.or_else(|| duration(row,
            &["/balance", "/bankHours", "/hourBank", "/bankHoursBalance", "/hourBankBalance", "/timeBankBalance", "/bankHours/balance", "/hourBank/balance"],
            &["/balanceMinutes", "/bankMinutes", "/hourBankMinutes", "/bankHoursBalanceMinutes", "/timeBankBalanceMinutes", "/bankHours/balanceMinutes", "/hourBank/balanceMinutes", "/balance"],
        ));
        status.shift = status.shift.or_else(|| field_text(row, &["/shift", "/shift/name", "/journey/name", "/journeyRule/name", "/schedule/name"]));
    }
    Ok(status)
}

#[tauri::command]
pub async fn ponto_get_status(window: WebviewWindow, state: State<'_, PontoState>) -> Result<PontoStatus, String> {
    authorized(&window, crate::island::WINDOW_LABEL)?;
    let local = LocalTime::now()?;
    let today = local.day();
    let mut active = state.session.lock().await;
    let mut credentials = saved().await?.ok_or(NOT_CONNECTED)?;
    if active.is_none() {
        *active = Some(Session::restore(&credentials)?);
    }
    let session = active.as_mut().ok_or(NOT_CONNECTED)?;
    let profile = refresh_profile(session, &credentials, Some(&local)).await;
    // The employee profile belongs to the account even when the report fails.
    save_session(session, &mut credentials).await?;
    let mut reply = session.report(&today).await?;
    if reply.expired() {
        *session = renew_session(session, &credentials).await?;
        save_session(session, &mut credentials).await?;
        reply = session.report(&today).await?;
    }
    if reply.expired() {
        return Err(profile.err().unwrap_or_else(|| EXPIRED.into()));
    }
    if !reply.status.is_success() || reply.rejected() || reply.body.is_null() {
        return Err(profile.err().unwrap_or_else(|| "Não foi possível consultar o relatório do Ponto Meu.".into()));
    }
    make_status(&reply.body, session, &today)
}

fn jpeg(value: Option<String>) -> Result<Option<String>, String> {
    let Some(value) = value else { return Ok(None) };
    let error = "A foto precisa ser um JPEG válido de até 1 MB.";
    let photo = value.strip_prefix("data:image/jpeg;base64,").unwrap_or(&value);
    if photo.len() > PHOTO_LIMIT.div_ceil(3) * 4 {
        return Err(error.into());
    }
    let bytes = STANDARD.decode(photo).map_err(|_| error)?;
    if bytes.len() > PHOTO_LIMIT || !bytes.starts_with(&[0xff, 0xd8, 0xff]) || !bytes.ends_with(&[0xff, 0xd9]) {
        return Err(error.into());
    }
    Ok(Some(photo.to_owned()))
}

#[tauri::command]
pub async fn ponto_register(
    window: WebviewWindow,
    state: State<'_, PontoState>,
    latitude: f64,
    longitude: f64,
    photo_base64: Option<String>,
) -> Result<PontoReceipt, String> {
    authorized(&window, crate::island::WINDOW_LABEL)?;
    if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return Err("Não foi possível obter uma localização válida para registrar o ponto.".into());
    }
    let _registering = state.registering.try_lock().map_err(|_| "Já há uma batida em andamento.")?;
    let photo = jpeg(photo_base64)?;
    let date = LocalTime::now()?.timestamp();
    let mut body = json!({
        "date": date, "ipAddress": "", "localDate": date,
        "location": { "lat": latitude, "lng": longitude },
        "userData": { "device": "Desktop", "gatewayMac": null, "operatingSystem": "Windows 10" }
    });
    if let Some(photo) = photo {
        body["photoBase64"] = json!(photo);
    }
    let mut active = state.session.lock().await;
    let session = connected(&mut active).await?;
    let mut reply = session.register(&body).await?;
    if !reply.complete {
        return Err(UNCERTAIN.into());
    }
    if reply.auth_rejected() && !has_receipt(&reply.body) {
        let mut credentials = saved().await?.ok_or(NOT_CONNECTED)?;
        *session = renew_session(session, &credentials).await?;
        save_session(session, &mut credentials).await?;
        reply = session.register(&body).await?;
    }
    if !reply.complete || (has_receipt(&reply.body) && (!reply.status.is_success() || reply.rejected())) {
        return Err(UNCERTAIN.into());
    }
    if reply.expired() {
        return Err(EXPIRED.into());
    }
    if reply.status.is_client_error() || reply.rejected() {
        return Err("O Ponto Meu recusou o registro. Confira sua localização e permissões.".into());
    }
    if !reply.status.is_success() {
        return Err(UNCERTAIN.into());
    }
    receipt(&reply.body).ok_or_else(|| UNCERTAIN.into())
}

const RECEIPT_NSR: &[&str] = &["/nsr", "/NSR", "/point/nsr", "/record/nsr", "/receipt/nsr"];

fn has_receipt(body: &Value) -> bool {
    [body, payload(body)].into_iter().any(|data| {
        fields(data, RECEIPT_NSR).is_some() || data.get("receipt").is_some_and(Value::is_object)
            || data["success"] == true || data["ok"] == true
    })
}

fn receipt(body: &Value) -> Option<PontoReceipt> {
    let data = payload(body);
    let nsr = field_id(data, RECEIPT_NSR).or_else(|| field_id(body, RECEIPT_NSR))?;
    let date_paths = &["/localDate", "/point/localDate", "/record/localDate", "/receipt/localDate"];
    let local_date = field_text(data, date_paths).or_else(|| field_text(body, date_paths))?;
    Some(PontoReceipt { nsr, local_date })
}
