use std::net::TcpListener;

use tokio::sync::oneshot;

use crate::oauth_loopback;

pub(super) use crate::oauth_loopback::bind;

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
        let callback = tokio::select! {
            biased;
            _ = cancelled => return Ok(()),
            received = oauth_loopback::wait(listener, redirect_uri, state) => received?,
        };

        // Keep the accepted socket on the reactor that registered it on Windows.
        let result = complete(callback.code)
            .await
            .unwrap_or_else(|_| Err("auth_failed".into()));
        reply(callback.stream, result).await;
        Ok(())
    })
}

async fn reply(mut stream: tokio::net::TcpStream, result: Result<(), String>) {
    let name = crate::APP_NAME;
    let message = match result {
        Ok(()) => format!("Spotify conectado ao {name}! Pode fechar esta aba."),
        Err(error) if error == "access_denied" => {
            "A autorização do Spotify foi cancelada. Pode fechar esta aba.".into()
        }
        Err(_) => {
            format!("A conexão com o Spotify falhou. Confira o erro nas Configurações do {name}.")
        }
    };
    oauth_loopback::write_page(
        &mut stream,
        "200 OK",
        &format!("{name} · Spotify"),
        &message,
    )
    .await;
}
