//! Shared, bounded HTTP callback for desktop OAuth in the system browser.

use std::net::TcpListener;
use std::time::Duration;

use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::timeout;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(180);
const HTTP_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) struct Callback {
    pub(crate) stream: tokio::net::TcpStream,
    pub(crate) code: Result<String, &'static str>,
}

pub(crate) fn bind() -> Result<(TcpListener, String), &'static str> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "link_unavailable")?;
    let port = listener
        .local_addr()
        .map_err(|_| "link_unavailable")?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|_| "link_unavailable")?;
    Ok((listener, format!("http://127.0.0.1:{port}/callback")))
}

pub(crate) async fn wait(
    listener: TcpListener,
    redirect_uri: &str,
    state: &str,
) -> Result<Callback, &'static str> {
    let listener = tokio::net::TcpListener::from_std(listener).map_err(|_| "link_unavailable")?;
    // Owning the listener here closes it when the callback is accepted or the wait ends.
    timeout(LOGIN_TIMEOUT, accept(&listener, redirect_uri, state))
        .await
        .map_err(|_| "auth_timeout")?
}

async fn accept(
    listener: &tokio::net::TcpListener,
    redirect_uri: &str,
    state: &str,
) -> Result<Callback, &'static str> {
    let authority = redirect_uri
        .trim_start_matches("http://")
        .trim_end_matches("/callback");
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|_| "link_unavailable")?;
        if let Ok(Some(code)) = timeout(
            HTTP_TIMEOUT,
            read_callback(&mut stream, authority, redirect_uri, state),
        )
        .await
        {
            return Ok(Callback { stream, code });
        }
        write_page(
            &mut stream,
            "400 Bad Request",
            crate::APP_NAME,
            "Retorno de autorização inválido.",
        )
        .await;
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
        if let Some(end) = bytes[..used]
            .windows(4)
            .position(|chunk| chunk == b"\r\n\r\n")
        {
            break std::str::from_utf8(&bytes[..end]).ok()?;
        }
    };
    parse_request(request, authority, redirect_uri, expected_state)
}

fn parse_request(
    request: &str,
    authority: &str,
    redirect_uri: &str,
    expected_state: &str,
) -> Option<Result<String, &'static str>> {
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

pub(crate) async fn write_page(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    title: &str,
    message: &str,
) {
    let body = format!("<!doctype html><html lang=\"pt-BR\"><meta charset=\"utf-8\"><title>{title}</title><main><p>{message}</p></main></html>");
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    );
    let _ = timeout(HTTP_TIMEOUT, stream.write_all(response.as_bytes())).await;
}

#[cfg(test)]
mod tests {
    use super::parse_request;

    fn callback(path: &str, host: &str) -> Option<Result<String, &'static str>> {
        parse_request(
            &format!("GET {path} HTTP/1.1\r\nHost: {host}"),
            "127.0.0.1:50412",
            "http://127.0.0.1:50412/callback",
            "expected",
        )
    }

    #[test]
    fn accepts_the_code_or_denial_only_for_the_expected_state() {
        let host = "127.0.0.1:50412";
        assert_eq!(
            callback("/callback?code=a%2Fb&state=expected", host),
            Some(Ok("a/b".into()))
        );
        assert_eq!(
            callback("/callback?error=access_denied&state=expected", host),
            Some(Err("access_denied"))
        );
        assert_eq!(
            callback("/callback?error=access_denied&state=other", host),
            None
        );
        assert_eq!(callback("/callback?code=value", host), None);
    }

    #[test]
    fn rejects_unrelated_paths_hosts_and_ambiguous_callbacks() {
        let host = "127.0.0.1:50412";
        assert_eq!(
            callback("/favicon.ico?code=value&state=expected", host),
            None
        );
        assert_eq!(
            callback("/callback?code=value&state=expected", "elsewhere.test"),
            None
        );
        assert_eq!(
            callback("/callback?code=value&state=expected&state=expected", host),
            None
        );
        assert_eq!(
            callback(
                "/callback?code=value&state=expected&error=access_denied",
                host
            ),
            None
        );
    }
}
