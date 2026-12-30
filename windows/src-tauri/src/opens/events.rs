use super::{dial_failed, ended, peer_status, report, Phase};
use crate::opens::{extension, token, user, ActiveToken, Error};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};
use tauri::AppHandle;
use tokio::net::TcpStream;
use tokio_rustls::rustls::{crypto::ring, pki_types::ServerName, ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest, protocol::WebSocketConfig, Error as WebSocketError, Message,
};

const HOST: &str = "cstate.opens.com.br";

// Use the existing Rustls provider and trust roots, without ever following a redirect.
static TLS: LazyLock<Option<TlsConnector>> = LazyLock::new(|| {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .ok()
        .map(|builder| {
            TlsConnector::from(Arc::new(
                builder.with_root_certificates(roots).with_no_client_auth(),
            ))
        })
});

#[derive(Clone, Copy)]
enum Failure {
    Denied,
    Disconnected,
}

struct Operator {
    user: String,
    company: String,
    device: String,
}

pub(super) async fn run(app: AppHandle, generation: u64, device_override: Option<String>) {
    let mut delay = Duration::from_secs(4);
    loop {
        let started = std::time::Instant::now();
        match token(None).await {
            Ok(auth) => {
                if let Ok(profile) = user(&auth).await {
                    let device = device_override.clone().or_else(|| profile.endpoint.map(|value| value.text()));
                    let (Some(user), Some(company), Some(device)) =
                        (profile.id, profile.company_id, device)
                    else {
                        return;
                    };
                    let Some(device) = extension(&device) else {
                        return;
                    };
                    let operator = Operator {
                        user: user.text(),
                        company: company.text(),
                        device: device.to_owned(),
                    };
                    if matches!(
                        listen(&app, generation, &auth, &operator).await,
                        Err(Failure::Denied)
                    ) && token(Some(&auth)).await.is_err()
                    {
                        return;
                    }
                }
            }
            Err(Error::Unavailable | Error::RateLimited) => {}
            Err(_) => return, // Wait for a credential or settings change.
        }
        if started.elapsed() > Duration::from_secs(30) {
            delay = Duration::from_secs(4);
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(60));
    }
}

async fn listen(
    app: &AppHandle,
    generation: u64,
    auth: &ActiveToken,
    operator: &Operator,
) -> Result<(), Failure> {
    let mut url = reqwest::Url::parse("wss://cstate.opens.com.br/socket.io/")
        .map_err(|_| Failure::Disconnected)?;
    let jwt = auth
        .jwt
        .header
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(Failure::Denied)?;
    url.query_pairs_mut()
        .append_pair("EIO", "4")
        .append_pair("transport", "websocket")
        .append_pair("token", jwt)
        .append_pair("device", &operator.device)
        .append_pair("room", &operator.company)
        .append_pair("userId", &operator.user)
        .append_pair("lifeline", "true");
    let connect = async {
        let tcp = TcpStream::connect((HOST, 443))
            .await
            .map_err(|_| Failure::Disconnected)?;
        let tls = TLS
            .as_ref()
            .ok_or(Failure::Disconnected)?
            .connect(
                ServerName::try_from(HOST).map_err(|_| Failure::Disconnected)?,
                tcp,
            )
            .await
            .map_err(|_| Failure::Disconnected)?;
        let mut req = url
            .as_str()
            .into_client_request()
            .map_err(|_| Failure::Disconnected)?;
        req.headers_mut().insert(
            "Origin",
            "https://manager.opens.com.br"
                .parse()
                .map_err(|_| Failure::Disconnected)?,
        );
        let config = WebSocketConfig::default()
            .max_message_size(Some(128 * 1024))
            .max_frame_size(Some(128 * 1024));
        tokio_tungstenite::client_async_with_config(req, tls, Some(config))
            .await
            .map_err(|err| match err {
                WebSocketError::Http(response)
                    if matches!(response.status().as_u16(), 401 | 403) =>
                {
                    Failure::Denied
                }
                _ => Failure::Disconnected,
            })
    };
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(8), connect)
        .await
        .map_err(|_| Failure::Disconnected)??;
    let mut joined = false;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(75), ws.next())
            .await
            .map_err(|_| Failure::Disconnected)?
            .ok_or(Failure::Disconnected)?
            .map_err(|_| Failure::Disconnected)?;
        match frame {
            Message::Text(text) => {
                let packet = text.as_str();
                if packet.starts_with('0') {
                    ws.send(Message::Text("40".into()))
                        .await
                        .map_err(|_| Failure::Disconnected)?;
                } else if let Some(ping) = packet.strip_prefix('2') {
                    ws.send(Message::Text(format!("3{ping}").into()))
                        .await
                        .map_err(|_| Failure::Disconnected)?;
                } else if packet.starts_with("44") {
                    return Err(Failure::Denied);
                } else if packet.starts_with("41") || packet == "1" {
                    return Err(Failure::Disconnected);
                } else if !joined && packet.starts_with("40") {
                    let room = format!("{}:{}", operator.device, operator.company);
                    let join = format!("42{}", json!(["join-room", room]));
                    // Subscribe to the same room as the webphone. The browser owns queue login and SIP.
                    ws.send(Message::Text(join.into()))
                        .await
                        .map_err(|_| Failure::Disconnected)?;
                    joined = true;
                } else if joined {
                    if let Some(event) = packet.strip_prefix("42") {
                        receive(app, generation, event, operator);
                    }
                }
            }
            Message::Ping(_) => ws.flush().await.map_err(|_| Failure::Disconnected)?,
            Message::Close(_) => return Err(Failure::Disconnected),
            _ => {}
        }
    }
}

fn field(value: &Value, field: &str) -> Option<String> {
    let value = value.get(field)?;
    let value = match value {
        Value::String(value) => value.to_owned(),
        Value::Number(value) => value.to_string(),
        _ => return None,
    };
    let clean: String = value
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    (!clean.trim().is_empty()).then_some(clean)
}

fn redact_call_message(mut rest: &str) -> String {
    let word_char = |c: char| c.is_ascii_alphanumeric() || "-_.+/%".contains(c);
    let opaque = |word: &str| {
        word.len() >= 24
            && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_+/%".contains(&b))
    };
    let mut result = String::new();
    while let Some(start) = rest.find(word_char) {
        let (prefix, tail) = rest.split_at(start);
        let (word, after) = tail.split_at(tail.find(|c| !word_char(c)).unwrap_or(tail.len()));
        result.push_str(prefix);
        let key = word.to_ascii_lowercase().replace(['-', '_'], "");
        let sensitive = [
            "password", "passwd", "senha", "token", "secret", "authorization", "apikey", "accesskey", "cookie",
        ].iter().any(|&name| key.contains(name))
            || matches!(key.as_str(), "auth" | "jwt" | "pwd" | "pass" | "passphrase" | "credential" | "credentials" | "key" | "sessionid" | "xauth");
        let assignment = after.trim_start_matches([' ', '\t', '\'', '"']).starts_with([':', '=']);
        let auth_scheme = matches!(key.as_str(), "bearer" | "basic" | "digest" | "jwt")
            && after.starts_with([' ', '\t']);
        let uri = after.strip_prefix("://").or_else(|| {
            matches!(key.as_str(), "sip" | "sips").then(|| after.strip_prefix(':')).flatten()
        });
        let uri_credentials = uri
            .and_then(|value| value.split(['/', '?', '#', ' ', '\r', '\n', '>', '"', '\'']).next())
            .and_then(|authority| authority.rsplit_once('@'))
            .is_some_and(|(user, _)| after.starts_with("://") || user.contains(':'));
        if (sensitive && (assignment || after.starts_with([' ', '\t']))) || auth_scheme || uri_credentials {
            // A credencial pode ter espaços, aspas ou parâmetros adicionais.
            result.push_str("[oculto]");
            return result.chars().take(320).collect();
        }
        if opaque(word) {
            result.push_str("[oculto]");
            rest = after;
            continue;
        }
        for (index, segment) in word.split('/').enumerate() {
            if index > 0 {
                result.push('/');
            }
            let jwt = segment.starts_with("eyJ") && segment.contains('.');
            result.push_str(if jwt || opaque(segment.trim_end_matches('.')) { "[oculto]" } else { segment });
        }
        rest = after;
    }
    result.push_str(rest);
    result.chars().take(320).collect()
}

fn receive(app: &AppHandle, generation: u64, frame: &str, operator: &Operator) {
    let Ok((event, payload)) = serde_json::from_str::<(String, Value)>(frame) else {
        return;
    };
    if event.strip_prefix("peerStatus-") == Some(operator.device.as_str()) {
        let online = [payload.get("online"), payload.pointer("/data/online")]
            .into_iter()
            .flatten()
            .find_map(Value::as_bool);
        if let Some(online) = online {
            peer_status(app, generation, &operator.device, online);
        }
        let status = match online {
            Some(true) => "true",
            Some(false) => "false",
            None => "[ausente]",
        };
        crate::log::line(format!("[opens-discagem cstate] evento={event} online={status}"));
    }
    if field(payload.get("agent").unwrap_or(&Value::Null), "peer")
        .or_else(|| field(&payload, "peer"))
        .is_some_and(|peer| peer != operator.device)
    {
        return;
    }
    if event == "call-failed" {
        let message = [payload.get("message"), payload.pointer("/error/message"), payload.pointer("/data/message")]
            .into_iter()
            .flatten()
            .find_map(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(redact_call_message);
        let log_message = message.as_deref().unwrap_or("[ausente]");
        crate::log::line(format!("[opens-discagem cstate] evento=call-failed message={log_message:?}"));
        dial_failed(app, generation, &operator.device, message.as_deref());
    }
    let key = field(&payload, "linkedid");
    let channel = field(&payload, "channel");
    let id = |preferred| field(&payload, preferred).unwrap_or_default();
    match event.as_str() {
        "ringing-to" => report(
            app,
            generation,
            Phase::Ringing,
            id("from"),
            key,
            channel,
            None,
        ),
        "ringing-from" if field(&payload, "to").is_some() => {
            report(
                app,
                generation,
                Phase::Dialing,
                id("to"),
                key,
                channel,
                None,
            );
        }
        "oncall" => {
            report(
                app,
                generation,
                Phase::Active,
                id("from"),
                key,
                channel,
                None,
            );
        }
        "peerhangup" | "call-failed" => ended(app, generation, key.as_deref(), None),
        _ => {}
    }
}
