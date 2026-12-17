use std::net::TcpListener;
use std::time::Duration;

use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;
use tokio::time::timeout;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(180);
const HTTP_TIMEOUT: Duration = Duration::from_secs(2);

struct Callback {
    stream: tokio::net::TcpStream,
    code: Result<String, &'static str>,
}

pub(super) fn bind() -> Result<(TcpListener, String), &'static str> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "link_unavailable")?;
    let port = listener.local_addr().map_err(|_| "link_unavailable")?.port();
    listener.set_nonblocking(true).map_err(|_| "link_unavailable")?;
    Ok((listener, format!("http://127.0.0.1:{port}/callback")))
}

/// Runs on the login's own thread. The listener is dropped before token exchange starts.
pub(super) fn serve(
    listener: TcpListener,
    redirect_uri: &str,
    state: &str,
    cancelled: oneshot::Receiver<()>,
    complete: impl FnOnce(Result<String, &'static str>) -> oneshot::Receiver<Result<(), String>>,
) -> Result<(), &'static str> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "link_unavailable")?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener).map_err(|_| "link_unavailable")?;
        let callback = tokio::select! {
            biased;
            _ = cancelled => return Ok(()),
            received = timeout(LOGIN_TIMEOUT, accept(&listener, redirect_uri, state)) => {
                received.map_err(|_| "auth_timeout")??
            }
        };
        drop(listener);

        // Keep the accepted socket on the reactor that registered it on Windows.
        let result = complete(callback.code).await.unwrap_or_else(|_| Err("auth_failed".into()));
        reply(callback.stream, result).await;
        Ok(())
    })
}

async fn accept(
    listener: &tokio::net::TcpListener,
    redirect_uri: &str,
    state: &str,
) -> Result<Callback, &'static str> {
    let authority = redirect_uri.trim_start_matches("http://").trim_end_matches("/callback");
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|_| "link_unavailable")?;
        if let Ok(Some(code)) = timeout(HTTP_TIMEOUT, read_callback(&mut stream, authority, redirect_uri, state)).await {
            return Ok(Callback { stream, code });
        }
        write_page(&mut stream, "400 Bad Request", "Retorno de autorização inválido.").await;
    }
}

async fn read_callback(
    stream: &mut tokio::net::TcpStream,
    authority: &str,
    redirect_uri: &str,
    expected_state: &str,
) -> Option<Result<String, &'static str>> {
    let mut bytes = [0; 8192];
    let mut used = 0;
    let request = loop {
        let count = stream.read(&mut bytes[used..]).await.ok()?;
        if count == 0 {
            return None;
        }
        used += count;
        if let Some(end) = bytes[..used].windows(4).position(|chunk| chunk == b"\r\n\r\n") {
            break std::str::from_utf8(&bytes[..end]).ok()?;
        }
    };
    let (line, headers) = request.split_once("\r\n")?;
    let mut line = line.split_ascii_whitespace();
    if line.next()? != "GET" {
        return None;
    }
    let query = line.next()?.strip_prefix("/callback?")?;
    if !matches!(line.next()?, "HTTP/1.0" | "HTTP/1.1") || line.next().is_some() {
        return None;
    }
    let mut hosts = headers.lines().filter_map(|header| {
        let (name, value) = header.split_once(':')?;
        name.eq_ignore_ascii_case("host").then_some(value.trim())
    });
    if hosts.next() != Some(authority) || hosts.next().is_some() {
        return None;
    }

    let callback = Url::parse(&format!("{redirect_uri}?{query}")).ok()?;
    if callback.fragment().is_some() {
        return None;
    }
    let (mut state, mut code, mut error) = (None, None, None);
    for (key, value) in callback.query_pairs() {
        let field = match key.as_ref() {
            "state" => &mut state,
            "code" => &mut code,
            "error" => &mut error,
            _ => continue,
        };
        if field.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if state.as_deref() != Some(expected_state) {
        return None;
    }
    match (code, error.as_deref()) {
        (Some(code), None) if !code.is_empty() => Some(Ok(code)),
        (None, Some("access_denied")) => Some(Err("access_denied")),
        (None, Some(_)) => Some(Err("auth_failed")),
        _ => None,
    }
}

async fn reply(mut stream: tokio::net::TcpStream, result: Result<(), String>) {
    let name = crate::APP_NAME;
    let message = match result {
        Ok(()) => format!("Spotify conectado ao {name}! Pode fechar esta aba."),
        Err(error) if error == "access_denied" => "A autorização do Spotify foi cancelada. Pode fechar esta aba.".into(),
        Err(_) => format!("A conexão com o Spotify falhou. Confira o erro nas Configurações do {name}."),
    };
    write_page(&mut stream, "200 OK", &message).await;
}

async fn write_page(stream: &mut tokio::net::TcpStream, status: &str, message: &str) {
    let name = crate::APP_NAME;
    let body = format!("<!doctype html><html lang=\"pt-BR\"><meta charset=\"utf-8\"><title>{name} · Spotify</title><main><p>{message}</p></main></html>");
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    );
    let _ = timeout(HTTP_TIMEOUT, stream.write_all(response.as_bytes())).await;
}
