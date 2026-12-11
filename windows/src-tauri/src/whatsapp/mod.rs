// WhatsApp in the island (experimental), the Windows and Linux port of the Mac's WhatsAppController.swift.
//
// Talks to the local gateway the user runs (GOWA, which Coucou can install and start itself, or
// OpenWA), receives new messages on a webhook bound to 127.0.0.1, falls back to polling every 20 s
// when no webhook comes, and keeps conversations and previews in memory. Opening a preview in the
// OS viewer writes a temporary image. Runs while the integration is on and its pill is active: otherwise there is no
// timer, no listener and no request at all.
//
// The rules (inbox, filters, signatures, limits) are in model.rs and gateway.rs, the HTTP calls in
// provider.rs, the listener in webhook.rs, GOWA's install and process in install.rs and process.rs.
// The island draws what `IslandView` says (src/views/whatsapp.ts), Settings what `SettingsView`
// says (src/settings/whatsapp.ts); both only ever see status codes, which they translate.

pub mod archive;
pub mod gateway;
pub mod install;
mod media;
pub mod model;
#[cfg(windows)]
mod notifications;
pub mod prefs;
pub mod process;
pub mod provider;
pub mod webhook;

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, WebviewWindow};

use gateway::{Kind, Link, WebhookEvent};
use install::Step;
use model::{Conversation, Filters, Inbox, Message, Outcome, RateLimit, Refusal};
use prefs::Prefs;
use provider::{Provider, WaError};
use webhook::Listener;

pub const PILL_ID: &str = "integration_whatsapp";
const WEBHOOK_PATH: &str = "/whatsapp";
/// Credential store entries, Rust-only (secrets.rs INTERNAL_KEYS): the webview never reads them.
pub const URL_KEY: &str = "whatsapp-url";
pub const CREDENTIAL_KEY: &str = "whatsapp-api-key";
pub const SECRET_KEY: &str = "whatsapp-webhook-secret";

const ISLAND_EVENT: &str = "whatsapp";
const PILL_EVENT: &str = "whatsapp-pill";
const SETTINGS_EVENT: &str = "whatsapp-settings";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum LinkState {
    Off,
    /// The gateway's address can't be used.
    BadUrl,
    Connecting,
    /// The gateway runs, WhatsApp isn't linked: the QR is shown in Settings.
    NeedsQr,
    Connected,
    Unreachable,
    Unauthorized,
    /// The gateway's own error message.
    Failed { detail: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum WebhookState {
    Off,
    /// Listening on the port, not yet accepted by the gateway.
    Listening,
    /// The gateway accepted the address: messages come on their own.
    Registered,
    /// The gateway refused it (its message): polling instead.
    Refused { detail: String },
    /// The port is taken.
    PortBusy { port: u16 },
}

/// Why the last reply didn't go (shown under the field until the next try).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum SendError {
    TooLong,
    TooFast,
    Unreachable,
    Unauthorized,
    NeedsQr,
    Refused { detail: String },
}

/// What happens to the pill (src/island/whatsapp.ts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PillEvent {
    /// The conversation name for Mochi and the sender and preview for the folded island.
    Message {
        chat: String,
        id: String,
        name: String,
        sender: String,
        text: String,
        media: model::Media,
    },
    Read { chat: String, ids: Vec<String>, unread: u32 },
    /// Turned off: the pill goes back to idle.
    Reset,
}

/// What the island shows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandView {
    pub on: bool,
    pub generation: u64,
    pub visual_media: bool,
    pub link: LinkState,
    /// Newest first, filters applied.
    pub conversations: Vec<Conversation>,
    pub unread: u32,
    pub sending: bool,
    pub send_error: Option<SendError>,
    /// The gateway failed twice in a row: a small red dot on the pill.
    pub down: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredChat {
    pub id: String,
    pub name: String,
}

/// What Settings shows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub prefs: Prefs,
    /// The address typed in Settings, "" for the gateway's default.
    pub url: String,
    pub default_url: String,
    pub has_credential: bool,
    pub link: LinkState,
    pub webhook: WebhookState,
    /// A `data:image/png;base64,…` URL while WhatsApp waits for the scan.
    pub qr: Option<String>,
    /// This account's number once linked.
    pub me: Option<String>,
    pub install: Step,
    /// A GOWA binary Coucou can start (the one it installed, or one the user gave).
    pub installed: bool,
    /// Where GOWA keeps its WhatsApp session (and Coucou the binary it installed).
    pub gowa_dir: String,
    pub pill_active: bool,
    pub ignored: Vec<IgnoredChat>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "camelCase")]
pub enum TestResult {
    Connected { who: String },
    NeedsQr,
    Connecting,
    BadUrl,
    Unreachable,
    Unauthorized,
    Refused { detail: String },
}

struct Ctl {
    prefs: Prefs,
    url: String,
    has_credential: bool,
    pill_active: bool,
    provider: Option<Arc<Provider>>,
    /// Bumped at each start and stop: an answer from before a restart is dropped.
    generation: u64,
    link: LinkState,
    webhook: WebhookState,
    secret: String,
    qr: Option<String>,
    qr_expiry: Option<Instant>,
    me: Option<String>,
    inbox: Inbox,
    media_cache: media::Cache,
    listener: Option<Listener>,
    ticker: Option<tauri::async_runtime::JoinHandle<()>>,
    tick: u64,
    refreshing: bool,
    polling: bool,
    backfilled: bool,
    last_webhook: Option<Instant>,
    last_poll_ms: i64,
    naming: HashSet<String>,
    /// The conversation open in the card: what arrives there is seen, so it isn't unread.
    open_chat: Option<String>,
    rate: RateLimit,
    /// Failed checks in a row (the gateway down, refusing, unreachable).
    failures: u32,
    down: bool,
    sending: bool,
    send_error: Option<SendError>,
    install: Step,
}

static CTL: LazyLock<Mutex<Ctl>> = LazyLock::new(|| {
    Mutex::new(Ctl {
        prefs: Prefs::default(),
        url: String::new(),
        has_credential: false,
        pill_active: false,
        provider: None,
        generation: 0,
        link: LinkState::Off,
        webhook: WebhookState::Off,
        secret: String::new(),
        qr: None,
        qr_expiry: None,
        me: None,
        inbox: Inbox::default(),
        media_cache: media::Cache::default(),
        listener: None,
        ticker: None,
        tick: 0,
        refreshing: false,
        polling: false,
        backfilled: false,
        last_webhook: None,
        last_poll_ms: 0,
        naming: HashSet::new(),
        open_chat: None,
        rate: RateLimit::default(),
        failures: 0,
        down: false,
        sending: false,
        send_error: None,
        install: Step::Idle,
    })
});

static APP: OnceLock<AppHandle> = OnceLock::new();

fn ctl() -> MutexGuard<'static, Ctl> {
    CTL.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Ctl {
    fn kind(&self) -> Kind {
        Kind::from_name(&self.prefs.gateway)
    }

    fn should_run(&self) -> bool {
        self.prefs.enabled && self.pill_active
    }

    fn filters(&self) -> Filters {
        Filters { mute_groups: self.prefs.mute_groups, ignored: self.prefs.ignored.iter().cloned().collect() }
    }

    fn effective_url(&self) -> String {
        if self.url.is_empty() { self.kind().default_url().to_string() } else { self.url.clone() }
    }

    fn webhook_alive(&self) -> bool {
        self.last_webhook.is_some_and(|t| t.elapsed() < Duration::from_secs(300))
    }

    fn island_view(&self) -> IslandView {
        let filters = self.filters();
        IslandView {
            on: self.provider.is_some(),
            generation: self.generation,
            visual_media: matches!(self.provider.as_deref(), Some(Provider::Gowa { .. })),
            link: self.link.clone(),
            conversations: self.inbox.visible(&filters).into_iter().cloned().collect(),
            unread: self.inbox.visible_unread(&filters),
            sending: self.sending,
            send_error: self.send_error.clone(),
            down: self.down,
        }
    }

    fn settings_view(&self) -> SettingsView {
        let path = self.prefs.gowa_path.trim();
        SettingsView {
            prefs: self.prefs.clone(),
            url: self.url.clone(),
            default_url: self.kind().default_url().to_string(),
            has_credential: self.has_credential,
            link: self.link.clone(),
            webhook: self.webhook.clone(),
            qr: self.qr.clone(),
            me: self.me.as_deref().map(model::display_number),
            install: self.install.clone(),
            installed: !path.is_empty() && process::is_runnable(std::path::Path::new(path)),
            gowa_dir: process::working_dir().to_string_lossy().into_owned(),
            pill_active: self.pill_active,
            ignored: self
                .prefs
                .ignored
                .iter()
                .map(|id| IgnoredChat {
                    id: id.clone(),
                    name: self.inbox.conversations.get(id).map(|c| c.name.clone()).unwrap_or_else(|| model::display_number(id)),
                })
                .collect(),
        }
    }
}

// ── Telling the pages ─────────────────────────────────────────────────────────

/// Both pages redraw from what changed. Never called with the lock held.
fn changed() {
    let Some(app) = APP.get() else { return };
    let (island, settings) = {
        let c = ctl();
        (c.island_view(), c.settings_view())
    };
    let _ = app.emit_to(crate::island::WINDOW_LABEL, ISLAND_EVENT, island);
    let _ = app.emit_to(crate::HUB_LABEL, SETTINGS_EVENT, settings);
}

fn pill(event: PillEvent) {
    if let Some(app) = APP.get() {
        let _ = app.emit_to(crate::island::WINDOW_LABEL, PILL_EVENT, event);
    }
}

fn spawn<F: std::future::Future<Output = ()> + Send + 'static>(f: F) {
    tauri::async_runtime::spawn(f);
}

/// GOWA started or stopped to match Settings, off the async threads (stopping it waits a second).
fn sync_gowa(c: &Ctl) {
    let wanted = c.prefs.auto_start && c.kind() == Kind::Gowa;
    let (binary, url) = (c.prefs.gowa_path.clone(), c.effective_url());
    let credential = if wanted { crate::secrets::get_internal(CREDENTIAL_KEY).unwrap_or_default() } else { String::new() };
    tauri::async_runtime::spawn_blocking(move || {
        process::sync(wanted, &binary, &url, &credential);
    });
}

/// The webhook's signing secret, made once (random, 64 hex characters), kept in the credential store.
fn webhook_secret() -> String {
    if let Some(s) = crate::secrets::get_internal(SECRET_KEY).filter(|s| s.len() >= 16) {
        return s;
    }
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 32];
    if SystemRandom::new().fill(&mut bytes).is_err() {
        return String::new(); // no secret, no webhook: polling only
    }
    let s = gateway::hex(&bytes);
    let _ = crate::secrets::set_internal(SECRET_KEY, &s);
    s
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

/// Called once at launch.
pub fn start(app: &AppHandle, active_integrations: &[String]) {
    let _ = APP.set(app.clone());
    {
        let mut c = ctl();
        c.prefs = prefs::load();
        c.url = crate::secrets::get_internal(URL_KEY).unwrap_or_default();
        c.has_credential = crate::secrets::get_internal(CREDENTIAL_KEY).is_some();
        c.pill_active = active_integrations.iter().any(|x| x == PILL_ID);
    }
    update();
}

/// Settings were saved: the pill turned on or off from anywhere is followed.
pub fn sync(active_integrations: &[String]) {
    let active = active_integrations.iter().any(|x| x == PILL_ID);
    let moved = {
        let mut c = ctl();
        let moved = c.pill_active != active;
        c.pill_active = active;
        moved
    };
    if moved {
        update();
    }
}

/// Coucou quits: GOWA goes with it, and so does everything in memory.
pub fn shutdown() {
    {
        let mut c = ctl();
        c.generation += 1;
        if let Some(ticker) = c.ticker.take() {
            ticker.abort();
        }
        c.media_cache = media::Cache::default();
        media::chat_changed();
        if let Some(l) = c.listener.take() {
            l.stop();
        }
        c.provider = None;
        c.inbox.clear();
    }
    media::clear_exports();
    process::stop_now();
}

fn update() {
    let (run, running) = {
        let c = ctl();
        (c.should_run(), c.provider.is_some())
    };
    if run && !running {
        begin();
    } else if !run && running {
        stop(true);
        changed();
    } else {
        changed();
    }
}

/// Settings changed (on/off, gateway, URL, credentials, port): start over.
fn settings_changed() {
    let forget = !ctl().should_run();
    stop(forget);
    update();
}

fn begin() {
    let secret = webhook_secret();
    let (gen, port, kind) = {
        let mut c = ctl();
        let kind = c.kind();
        let Some(base) = provider::parse_base(&c.effective_url()) else {
            c.link = LinkState::BadUrl;
            drop(c);
            changed();
            return;
        };
        let credential = crate::secrets::get_internal(CREDENTIAL_KEY);
        let Ok(provider) = Provider::new(kind, base, credential) else {
            c.link = LinkState::Unreachable;
            drop(c);
            changed();
            return;
        };
        c.provider = Some(Arc::new(provider));
        c.generation += 1;
        c.link = LinkState::Connecting;
        c.secret = secret.clone();
        c.tick = 0;
        // GOWA started by Coucou when asked to, before the first check.
        sync_gowa(&c);
        (c.generation, c.prefs.port, kind)
    };
    start_listener(gen, port, kind, secret);
    spawn_ticker(gen);
    changed();
    refresh();
}

/// Stops talking to the gateway. `forget`: the conversations go too.
fn stop(forget: bool) {
    let mut c = ctl();
    c.generation += 1;
    if let Some(ticker) = c.ticker.take() {
        ticker.abort();
    }
    c.media_cache = media::Cache::default();
    media::chat_changed();
    c.refreshing = false;
    c.polling = false;
    if let Some(l) = c.listener.take() {
        l.stop();
    }
    c.provider = None;
    c.link = LinkState::Off;
    c.webhook = WebhookState::Off;
    c.qr = None;
    c.qr_expiry = None;
    c.me = None;
    c.backfilled = false;
    c.last_webhook = None;
    c.naming.clear();
    c.failures = 0;
    c.down = false;
    c.sending = false;
    c.send_error = None;
    // Turned off: GOWA goes too. Otherwise begin() keeps it, or restarts it if its settings changed.
    if !c.should_run() {
        tauri::async_runtime::spawn_blocking(process::stop_now);
    }
    if forget {
        c.open_chat = None;
        c.inbox.clear();
        drop(c);
        pill(PillEvent::Reset);
    }
}

fn start_listener(gen: u64, port: u16, kind: Kind, secret: String) {
    let handler: webhook::Handler = Arc::new(move |request| {
        if request.method != "POST" || !request.path.starts_with(WEBHOOK_PATH) {
            return 404;
        }
        // Signed by the gateway with Coucou's secret, over the exact bytes received.
        if !gateway::verify(kind, &request.headers, &request.body, &secret) {
            return 401;
        }
        let body = request.body;
        spawn(async move { received(gen, kind, &body) });
        200
    });
    let listener = Listener::start(port, handler);
    let mut c = ctl();
    if c.generation != gen {
        if let Ok(l) = listener {
            l.stop();
        }
        return;
    }
    match listener {
        Ok(l) => {
            c.listener = Some(l);
            c.webhook = WebhookState::Listening;
        }
        Err(()) => c.webhook = WebhookState::PortBusy { port },
    }
}

fn spawn_ticker(gen: u64) {
    let ticker = tauri::async_runtime::spawn(async move {
        let mut last = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if ctl().generation != gen {
                break;
            }
            // Back from sleep (the 5 s took far longer): nothing is trusted, the gateway may have
            // restarted without Coucou's webhook.
            if last.elapsed() > Duration::from_secs(30) {
                let mut c = ctl();
                if c.webhook == WebhookState::Registered {
                    c.webhook = WebhookState::Listening;
                }
                c.last_webhook = None;
            }
            last = Instant::now();
            on_tick();
        }
    });
    let mut c = ctl();
    if c.generation == gen {
        if let Some(previous) = c.ticker.replace(ticker) {
            previous.abort();
        }
    } else {
        ticker.abort();
    }
}

fn on_tick() {
    // Paused from the tray: nothing reaches the network.
    if crate::integrations::PAUSED.load(Ordering::Relaxed) {
        return;
    }
    let (refresh_now, poll_now) = {
        let mut c = ctl();
        c.tick += 1;
        if c.link != LinkState::Connected {
            // Every 5 s while linking (QR, gateway coming up); every 30 s once the gateway has
            // been down for a minute.
            (!(c.failures > 12 && c.tick % 6 != 0), false)
        } else {
            // Every minute: still linked? Every 20 s: new messages, unless the webhook delivers.
            (c.tick % 12 == 0, c.tick % 4 == 0 && c.backfilled && !c.webhook_alive())
        }
    };
    if refresh_now {
        refresh();
    }
    if poll_now {
        poll();
    }
}

// ── Status and QR ─────────────────────────────────────────────────────────────

fn refresh() {
    let (provider, gen) = {
        let mut c = ctl();
        let Some(p) = c.provider.clone() else { return };
        if c.refreshing {
            return;
        }
        c.refreshing = true;
        (p, c.generation)
    };
    spawn(async move {
        let result = provider.status().await;
        let (mut register, mut backfill_now, mut ask_qr) = (false, false, false);
        {
            let mut c = ctl();
            if c.generation != gen {
                return;
            }
            match result {
                Ok(status) => {
                    if c.failures > 0 {
                        c.failures = 0;
                        c.down = false;
                    }
                    c.me = status.me;
                    match status.link {
                        Link::Connected => {
                            if c.link != LinkState::Connected {
                                c.qr = None;
                            }
                            c.link = LinkState::Connected;
                            register = c.webhook == WebhookState::Listening;
                            if !c.backfilled {
                                c.backfilled = true;
                                backfill_now = true;
                            }
                        }
                        Link::NeedsQr => {
                            c.link = LinkState::NeedsQr;
                            if c.qr.is_none() || c.qr_expiry.is_none_or(|t| Instant::now() > t) {
                                // Not asked again for 15 s even when nothing came: each GOWA login
                                // call restarts the pairing.
                                c.qr_expiry = Some(Instant::now() + Duration::from_secs(15));
                                ask_qr = true;
                            }
                        }
                        Link::Connecting => c.link = LinkState::Connecting,
                    }
                }
                Err(err) => apply(&mut c, err),
            }
        }
        changed();
        if register {
            register_webhook(&provider, gen).await;
        }
        if backfill_now {
            backfill(&provider, gen).await;
        }
        if ask_qr {
            let qr = provider.qr().await;
            let mut c = ctl();
            if c.generation == gen {
                match qr {
                    Ok(Some(qr)) => {
                        c.qr = Some(qr.data_url);
                        c.qr_expiry = Some(Instant::now() + Duration::from_secs(qr.seconds));
                    }
                    Ok(None) => {}
                    Err(err) => apply(&mut c, err),
                }
            }
            drop(c);
            changed();
        }
        let mut c = ctl();
        if c.generation == gen {
            c.refreshing = false;
        }
    });
}

fn apply(c: &mut Ctl, error: WaError) {
    c.link = match &error {
        WaError::Unreachable => LinkState::Unreachable,
        WaError::Unauthorized => LinkState::Unauthorized,
        WaError::NotLoggedIn => LinkState::NeedsQr,
        WaError::Refused(why) => LinkState::Failed { detail: why.clone() },
    };
    if error == WaError::NotLoggedIn {
        return;
    }
    c.failures += 1;
    // Twice in a row (not a gateway still starting): a small red dot on the pill, nothing more.
    if c.failures == 2 {
        c.down = true;
    }
    // GOWA started by Coucou and gone (crash, killed): started again, once a minute at most.
    if error == WaError::Unreachable {
        sync_gowa(c);
    }
}

/// One check from Settings' "Test connection": what the gateway says.
async fn test_connection() -> TestResult {
    // The running connection when there is one (a second one could race it for OpenWA's session).
    let provider = {
        let c = ctl();
        match c.provider.clone() {
            Some(p) => p,
            None => {
                let Some(base) = provider::parse_base(&c.effective_url()) else { return TestResult::BadUrl };
                match Provider::new(c.kind(), base, crate::secrets::get_internal(CREDENTIAL_KEY)) {
                    Ok(p) => Arc::new(p),
                    Err(_) => return TestResult::Unreachable,
                }
            }
        }
    };
    let mut attempt = 0;
    let status = loop {
        match provider.status().await {
            // GOWA just started by Coucou: a few seconds to come up.
            Err(WaError::Unreachable) if process::is_running() && attempt < 8 => {
                attempt += 1;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            other => break other,
        }
    };
    match status {
        Ok(s) => match s.link {
            Link::Connected => TestResult::Connected { who: s.me.as_deref().map(model::display_number).unwrap_or_default() },
            Link::NeedsQr => TestResult::NeedsQr,
            Link::Connecting => TestResult::Connecting,
        },
        Err(WaError::Unreachable) => TestResult::Unreachable,
        Err(WaError::Unauthorized) => TestResult::Unauthorized,
        Err(WaError::NotLoggedIn) => TestResult::NeedsQr,
        Err(WaError::Refused(detail)) => TestResult::Refused { detail },
    }
}

// ── Webhook ───────────────────────────────────────────────────────────────────

async fn register_webhook(provider: &Provider, gen: u64) {
    let (url, secret) = {
        let c = ctl();
        (format!("http://127.0.0.1:{}{WEBHOOK_PATH}", c.prefs.port), c.secret.clone())
    };
    if secret.is_empty() {
        return;
    }
    let result = provider.register_webhook(&url, &secret).await;
    {
        let mut c = ctl();
        if c.generation != gen {
            return;
        }
        match result {
            Ok(()) => c.webhook = WebhookState::Registered,
            Err(WaError::Refused(why)) => {
                crate::log::line(format!("whatsapp: the gateway refused the webhook: {why}"));
                c.webhook = WebhookState::Refused { detail: why };
            }
            // Tried again on the next minute's check.
            Err(_) => {}
        }
    }
    changed();
}

fn received(gen: u64, kind: Kind, body: &[u8]) {
    let (fresh, groups) = {
        let mut c = ctl();
        if c.generation != gen || c.provider.is_none() {
            return;
        }
        c.last_webhook = Some(Instant::now());
        if c.webhook != WebhookState::Registered {
            c.webhook = WebhookState::Registered;
        }
        let me = c.me.clone();
        match gateway::parse_webhook(kind, body, me.as_deref()) {
            Some(WebhookEvent::Message(message)) => ingest(&mut c, vec![message]),
            Some(WebhookEvent::Read { chat, ids, at }) => {
                let key = model::normalized(&chat);
                if c.filters().ignored.contains(&key) { return }
                c.inbox.remember_read_receipts(&key, &ids);
                let read = c.inbox.read_through(&key, &ids);
                if read.is_empty() { return }
                report_read(&c, &key, read, at);
                (None, Vec::new())
            }
            _ => return,
        }
    };
    after_ingest(gen, fresh, groups);
}

// ── Messages ──────────────────────────────────────────────────────────────────

/// The last hours of history, once linked: kept, but nothing counts as new.
async fn backfill(provider: &Arc<Provider>, gen: u64) {
    let me = ctl().me.clone();
    let since = gateway::now_ms() - 12 * 3600 * 1000;
    let Ok(messages) = provider.recent_messages(since, me.as_deref(), 20).await else { return };
    let groups = {
        let mut c = ctl();
        if c.generation != gen {
            return;
        }
        let filters = c.filters();
        // History: kept, never counted as unread, never announced.
        let chats: Vec<String> = messages.iter().map(|m| model::normalized(&m.chat)).collect();
        for message in messages {
            c.inbox.add(message, &filters, None, true);
        }
        let groups = chats.iter().filter_map(|chat| needs_name(&mut c, chat)).collect::<Vec<_>>();
        c.last_poll_ms = gateway::now_ms();
        groups
    };
    name_groups(provider.clone(), gen, groups);
    changed();
}

fn poll() {
    let (provider, gen, since, me) = {
        let mut c = ctl();
        let Some(p) = c.provider.clone() else { return };
        if c.polling || c.webhook_alive() || !c.backfilled {
            return;
        }
        c.polling = true;
        // A little overlap; duplicates are dropped.
        (p, c.generation, c.last_poll_ms - 30_000, c.me.clone())
    };
    spawn(async move {
        let started = gateway::now_ms();
        let result = provider.recent_messages(since, me.as_deref(), 8).await;
        let (fresh, groups) = {
            let mut c = ctl();
            if c.generation != gen {
                return;
            }
            c.polling = false;
            let Ok(messages) = result else { return };
            c.last_poll_ms = started;
            ingest(&mut c, messages)
        };
        after_ingest(gen, fresh, groups);
    });
}

/// Adds what arrived. Returns the newest message to announce, and the groups to name.
fn ingest(c: &mut Ctl, messages: Vec<Message>) -> (Option<PillEvent>, Vec<String>) {
    let filters = c.filters();
    let mut fresh = Vec::new();
    let mut groups = Vec::new();
    let mut read_open = None;
    for message in messages {
        let key = model::normalized(&message.chat);
        let id = message.id.clone();
        let from_me = message.from_me;
        let date = message.date;
        let preview = (!from_me).then(|| {
            let sender = if !message.sender_name.trim().is_empty() {
                message.sender_name.clone()
            } else if model::is_group(&key) && !message.sender.is_empty() {
                model::display_number(&message.sender)
            } else {
                String::new()
            };
            (sender, message.text.clone(), message.media.clone())
        });
        let outcome = c.inbox.add(message, &filters, None, false);
        if let Some(g) = needs_name(c, &key) {
            groups.push(g);
        }
        if outcome == Outcome::Duplicate || outcome == Outcome::Ignored {
            continue;
        }
        if from_me {
            let read = c.inbox.conversations[&key].messages.iter()
                .filter(|m| !m.from_me && m.date <= date).cloned().collect();
            report_read(c, &key, read, date);
            continue;
        }
        if c.inbox.take_read_receipt(&key, &id) {
            let read = c.inbox.read_through(&key, &[id]);
            report_read(c, &key, read, gateway::now_ms());
            continue;
        }
        if c.prefs.mark_read_on_open && c.open_chat.as_deref() == Some(key.as_str()) {
            read_open = Some(key);
            continue;
        }
        if outcome == Outcome::Notify {
            if let Some((sender, text, media)) = preview {
                let name = c.inbox.conversations[&key].name.clone();
                let sender = if sender.is_empty() { name.clone() } else { sender };
                fresh.push((date, PillEvent::Message { chat: key, id, name, sender, text, media }));
            }
        }
    }
    if let Some(chat) = read_open {
        if let Some((chat, last)) = mark_read(c, &chat) {
            if let Some(provider) = c.provider.clone() {
                spawn(async move { let _ = provider.mark_read(&chat, last.as_deref()).await; });
            }
        }
    }
    let fresh = fresh.into_iter().filter(|(_, event)| {
        matches!(event, PillEvent::Message { chat, id, .. } if c.inbox.is_unread(chat, id))
    }).max_by_key(|(date, _)| *date).map(|(_, event)| event);
    (fresh, groups)
}

fn after_ingest(gen: u64, fresh: Option<PillEvent>, groups: Vec<String>) {
    let provider = {
        let c = ctl();
        if c.generation != gen { return }
        if let Some(event) = fresh {
            if matches!(&event, PillEvent::Message { chat, id, .. } if c.inbox.is_unread(chat, id)) {
                pill(event);
            }
        }
        c.provider.clone()
    };
    if let Some(provider) = provider {
        name_groups(provider, gen, groups);
    }
    changed();
}

/// Groups arrive under their id (GOWA's webhook carries no group name): asked once.
fn needs_name(c: &mut Ctl, chat: &str) -> Option<String> {
    if !model::is_group(chat) || c.naming.contains(chat) {
        return None;
    }
    let conv = c.inbox.conversations.get(chat)?;
    if conv.name != model::display_number(chat) {
        return None;
    }
    c.naming.insert(chat.to_string());
    Some(chat.to_string())
}

fn name_groups(provider: Arc<Provider>, gen: u64, groups: Vec<String>) {
    if groups.is_empty() {
        return;
    }
    spawn(async move {
        for chat in groups {
            let Some(name) = provider.group_name(&chat).await else { continue };
            let mut c = ctl();
            if c.generation != gen {
                return;
            }
            c.inbox.rename(&chat, &name);
            drop(c);
            changed();
        }
    });
}

// ── The conversation ──────────────────────────────────────────────────────────

/// Marks the chat read here and, when it had something unread, on WhatsApp too (up to its newest
/// received message). Returns the receipt to send.
fn mark_read(c: &mut Ctl, chat: &str) -> Option<(String, Option<String>)> {
    let key = model::normalized(chat);
    let conv = c.inbox.conversations.get(&key)?;
    let had_unread = conv.unread > 0;
    let last = conv.messages.iter().rev().find(|m| !m.from_me).map(|m| m.id.clone());
    let read = c.inbox.mark_read(&key);
    report_read(c, &key, read, gateway::now_ms());
    // Nothing new: no receipt to send.
    had_unread.then_some((key, last))
}

fn report_read(c: &Ctl, chat: &str, read: Vec<Message>, _at: i64) {
    if read.is_empty() { return }
    let ids: Vec<_> = read.iter().map(|message| message.id.clone()).collect();
    let unread = c.inbox.visible_unread(&c.filters());
    pill(PillEvent::Read { chat: chat.to_owned(), ids, unread });
    #[cfg(windows)]
    if APP.get().is_some() {
        let conversation = &c.inbox.conversations[chat];
        let name = &conversation.name;
        if c.inbox.conversations.values().any(|other| other.id != chat && other.name.trim() == name.trim()) {
            return;
        }
        let through = read.iter().map(|message| message.date).max().unwrap_or_default();
        let next = conversation.messages.iter()
            .filter(|message| !message.from_me && message.date >= through && !read.iter().any(|m| m.id == message.id))
            .map(|message| message.date).min();
        notifications::dismiss(name.clone(), conversation.is_group, read, _at, next);
    }
}

/// A conversation opened in the card: its latest messages from the gateway, and the read receipt
/// when Settings says so.
fn open(chat: &str) {
    let key = model::normalized(chat);
    let (provider, gen, receipt, me, mark_on_open, revision, chat_changes) = {
        let mut c = ctl();
        c.send_error = None;
        c.open_chat = Some(key.clone());
        media::chat_changed();
        let Some(p) = c.provider.clone() else { return };
        let mark_on_open = c.prefs.mark_read_on_open;
        let receipt = if mark_on_open { mark_read(&mut c, &key) } else { None };
        let revision = c.inbox.conversations.get(&key).map(|conv| conv.unread_revision);
        (p, c.generation, receipt, c.me.clone(), mark_on_open, revision, media::subscribe())
    };
    changed();
    spawn(async move {
        if let Some((_, last)) = &receipt {
            let _ = provider.mark_read(&key, last.as_deref()).await;
        }
        let Ok((history, unread)) = provider.messages(&key, 10, me.as_deref()).await else { return };
        let newest = history.iter().rev().find(|m| !m.from_me).map(|m| m.id.clone());
        let newest = {
            let mut c = ctl();
            if c.generation != gen {
                return;
            }
            let unchanged = !chat_changes.has_changed().unwrap_or(true) &&
                c.inbox.conversations.get(&key).map(|conv| conv.unread_revision) == revision;
            let filters = c.filters();
            for message in history {
                c.inbox.add(message, &filters, None, true);
            }
            if unchanged && c.prefs.mark_read_on_open == mark_on_open {
                if mark_on_open {
                    let read = c.inbox.mark_read(&key);
                    report_read(&c, &key, read, gateway::now_ms());
                    newest.filter(|id| unread.is_some_and(|count| count > 0) || receipt.as_ref().is_some_and(|(_, last)| last.as_ref() != Some(id)))
                } else if let Some(unread) = unread {
                    let read = c.inbox.set_unread_count(&key, unread);
                    report_read(&c, &key, read, gateway::now_ms());
                    None
                } else { None }
            } else { None }
        };
        changed();
        if let Some(id) = newest {
            let _ = provider.mark_read(&key, Some(&id)).await;
        }
    });
}

fn close(chat: &str) {
    let mut c = ctl();
    if c.open_chat.as_deref() == Some(model::normalized(chat).as_str()) {
        c.open_chat = None;
        media::chat_changed();
    }
}

async fn visual_media(chat: &str, message_id: &str) -> Option<Arc<media::Visual>> {
    let chat = model::normalized(chat);
    let mut chat_changes = media::subscribe();
    let _download = tokio::select! {
        _ = chat_changes.changed() => return None,
        lock = media::DOWNLOAD.lock() => lock,
    };
    let (provider, generation) = {
        let mut c = ctl();
        if c.open_chat.as_deref() != Some(chat.as_str()) || chat_changes.has_changed().ok()? {
            return None;
        }
        if !c.inbox.conversations.get(&chat)?.messages.iter().any(|m| m.id == message_id && m.media.is_visual()) {
            return None;
        }
        if let Some(visual) = c.media_cache.get(&chat, message_id) {
            return Some(visual);
        }
        (c.provider.clone()?, c.generation)
    };
    let bytes = tokio::select! {
        _ = chat_changes.changed() => return None,
        data = provider.visual_media(&chat, message_id) => data?,
    };
    let visual = Arc::new(media::Visual::parse(bytes)?);
    let mut c = ctl();
    if c.generation != generation || c.open_chat.as_deref() != Some(chat.as_str()) || chat_changes.has_changed().ok()? {
        return None;
    }
    c.media_cache.insert(chat, message_id.to_owned(), visual.clone());
    Some(visual)
}

async fn audio_media(chat: &str, message_id: &str) -> Option<Vec<u8>> {
    let chat = model::normalized(chat);
    let mut chat_changes = media::subscribe();
    let _download = tokio::select! {
        _ = chat_changes.changed() => return None,
        lock = media::DOWNLOAD.lock() => lock,
    };
    let (provider, generation, digest, stored_mime) = {
        let c = ctl();
        if c.open_chat.as_deref() != Some(chat.as_str()) || c.link != LinkState::Connected || chat_changes.has_changed().ok()? {
            return None;
        }
        let message = c.inbox.conversations.get(&chat)?.messages.iter()
            .find(|message| message.id == message_id && message.media.is_audio())?;
        if message.audio_length.is_some_and(|length| length > media::MAX_AUDIO_BYTES as u64) {
            return None;
        }
        (c.provider.clone()?, c.generation, message.audio_sha256, message.audio_mime.clone())
    };
    let (bytes, mime) = tokio::select! {
        _ = chat_changes.changed() => return None,
        data = provider.audio_media(&chat, message_id) => data?,
    };
    if digest.is_some_and(|expected| ring::digest::digest(&ring::digest::SHA256, &bytes).as_ref() != expected) {
        return None;
    }
    let data = media::audio_response(bytes, stored_mime.as_deref().or(mime.as_deref()))?;
    let c = ctl();
    (c.generation == generation && c.open_chat.as_deref() == Some(chat.as_str())
        && c.link == LinkState::Connected && !chat_changes.has_changed().ok()?).then_some(data)
}

/// Sends a reply: only to a conversation already in the inbox, one at a time, a few a minute, and
/// only from the user's own Enter or click in the card. True once the gateway took it.
async fn send(chat: &str, text: &str, client_message_id: Option<String>) -> bool {
    let key = model::normalized(chat);
    let (provider, gen, body, me) = {
        let mut c = ctl();
        let Some(p) = c.provider.clone() else { return false };
        if c.sending {
            return false;
        }
        match model::check_reply(text, &key, &c.inbox) {
            Some(Refusal::TooLong) => {
                c.send_error = Some(SendError::TooLong);
                drop(c);
                changed();
                return false;
            }
            Some(_) => return false,
            None => {}
        }
        if !c.rate.allow(Instant::now()) {
            c.send_error = Some(SendError::TooFast);
            drop(c);
            changed();
            return false;
        }
        c.sending = true;
        c.send_error = None;
        (p, c.generation, text.trim().to_string(), c.me.clone())
    };
    changed();
    let result = provider.send(&body, &key).await;
    let receipt = {
        let mut c = ctl();
        // Turned off or restarted meanwhile: the inbox it belonged to is gone.
        if c.generation != gen {
            return result.is_ok();
        }
        c.sending = false;
        match result {
            Ok(id) => {
                let id = id.unwrap_or_else(|| format!("coucou-{}-{}", gateway::now_ms(), c.inbox.conversations.len()));
                let mut mine = Message::new(&id, &key, me.as_deref().unwrap_or(""), &body, gateway::now_ms());
                mine.from_me = true;
                mine.client_message_id = client_message_id.filter(|id| id.len() <= 64);
                mine.chat_name = c.inbox.conversations.get(&key).map(|conv| conv.name.clone());
                let filters = c.filters();
                c.inbox.add(mine, &filters, None, false);
                // Replying reads the conversation, whatever the setting.
                let read = c.inbox.mark_read(&key);
                let last = read.last().map(|m| m.id.clone());
                report_read(&c, &key, read, gateway::now_ms());
                Some(last)
            }
            Err(err) => {
                c.send_error = Some(match err {
                    WaError::Unreachable => SendError::Unreachable,
                    WaError::Unauthorized => SendError::Unauthorized,
                    WaError::NotLoggedIn => SendError::NeedsQr,
                    WaError::Refused(detail) => SendError::Refused { detail },
                });
                None
            }
        }
    };
    changed();
    match receipt {
        Some(last) => {
            spawn(async move { let _ = provider.mark_read(&key, last.as_deref()).await; });
            true
        }
        None => false,
    }
}

fn ignore(chat: &str) {
    let key = model::normalized(chat);
    {
        let mut c = ctl();
        c.prefs.ignored.push(key.clone());
        c.prefs = c.prefs.clone().cleaned();
        prefs::save(&c.prefs);
        c.inbox.remove(&key);
        if c.open_chat.as_deref() == Some(key.as_str()) {
            c.open_chat = None;
        }
    }
    changed();
}

/// What Settings' "Add" turns into a chat id: a phone number ("+33 6 12…") or a full id ("…@g.us").
pub fn chat_from_entry(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.contains('@') {
        return (raw.len() > 3 && !raw.chars().any(char::is_whitespace)).then(|| raw.to_string());
    }
    let digits: String = raw.chars().filter(char::is_ascii_digit).collect();
    (!digits.is_empty()).then(|| format!("{digits}@s.whatsapp.net"))
}

// ── WhatsApp itself ───────────────────────────────────────────────────────────

/// The card's ↗ when no app on this computer opens `whatsapp:` links.
const WEB_URL: &str = "https://web.whatsapp.com";

/// A person's number, for WhatsApp's `send?phone=` links. None for a group, a chat whose number
/// WhatsApp keeps hidden (`@lid`) or no chat at all: those open WhatsApp as it is.
fn phone_of(chat: Option<&str>) -> Option<String> {
    chat.map(model::normalized)
        .and_then(|jid| jid.strip_suffix("@s.whatsapp.net").map(str::to_string))
        .filter(|n| (6..=15).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

/// WhatsApp Desktop's own link: at a person's chat, or the app as it is.
pub fn app_link(chat: Option<&str>) -> String {
    match phone_of(chat) {
        Some(n) => format!("whatsapp://send?phone={n}"),
        None => "whatsapp://".into(),
    }
}

/// WhatsApp Web's, in the browser: at a person's chat, or its home page.
pub fn web_link(chat: Option<&str>) -> String {
    match phone_of(chat) {
        Some(n) => format!("{WEB_URL}/send?phone={n}"),
        None => WEB_URL.into(),
    }
}

/// WhatsApp Desktop when it is installed (the Microsoft Store app registers `whatsapp:`), at the
/// chat; WhatsApp Web in the browser otherwise. True when it went to the app.
fn open_in_whatsapp(chat: Option<&str>) -> bool {
    let app = crate::platform::handles_scheme("whatsapp");
    crate::platform::open_url(&if app { app_link(chat) } else { web_link(chat) });
    app
}

// ── GOWA install ──────────────────────────────────────────────────────────────

fn set_install(step: Step) {
    ctl().install = step;
    changed();
}

fn install() {
    {
        let mut c = ctl();
        if c.install.busy() {
            return;
        }
        c.install = Step::Checking;
    }
    changed();
    spawn(async move {
        match install::run(set_install).await {
            Ok(version) => {
                {
                    let mut c = ctl();
                    c.prefs.gowa_version = Some(version.clone());
                    c.prefs.gateway = "gowa".into();
                    c.prefs.gowa_path = process::installed_binary().to_string_lossy().into_owned();
                    c.prefs.auto_start = true;
                    prefs::save(&c.prefs);
                    // Back to http://127.0.0.1:3000.
                    let _ = crate::secrets::set_internal(URL_KEY, "");
                    c.url.clear();
                    c.install = Step::Done { version: version.clone() };
                }
                crate::log::line(format!("whatsapp: GOWA {version} installed ({} {})", gateway::release::this_os(), gateway::release::this_arch()));
                // Starts it; the QR follows.
                settings_changed();
            }
            Err(reason) => {
                crate::log::line(format!("whatsapp: GOWA install failed: {reason}"));
                set_install(Step::Failed { reason });
            }
        }
    });
}

// ── Commands ──────────────────────────────────────────────────────────────────

fn only(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label { Ok(()) } else { Err("not from this window".into()) }
}

#[tauri::command]
pub fn whatsapp_island(window: WebviewWindow) -> Result<IslandView, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    Ok(ctl().island_view())
}

#[tauri::command]
pub fn whatsapp_open(window: WebviewWindow, chat: String) -> Result<(), String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    open(&chat);
    Ok(())
}

#[tauri::command]
pub fn whatsapp_close(window: WebviewWindow, chat: String) -> Result<(), String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    close(&chat);
    Ok(())
}

#[tauri::command]
pub async fn whatsapp_media(window: WebviewWindow, chat: String, message_id: String) -> Result<tauri::ipc::Response, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    let data = visual_media(&chat, &message_id).await.map(|visual| visual.response()).unwrap_or_default();
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
pub async fn whatsapp_download_audio(window: WebviewWindow, chat: String, message_id: String) -> Result<tauri::ipc::Response, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    let data = audio_media(&chat, &message_id).await.unwrap_or_default();
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
pub async fn whatsapp_open_media(window: WebviewWindow, chat: String, message_id: String) -> Result<bool, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    #[cfg(windows)]
    if let Some(visual) = visual_media(&chat, &message_id).await {
        return Ok(tauri::async_runtime::spawn_blocking(move || media::open_external(&visual)).await.unwrap_or(false));
    }
    #[cfg(not(windows))]
    let _ = (chat, message_id);
    Ok(false)
}

/// The card's ↗: WhatsApp at the conversation open in the card (`open_in_whatsapp`). True when it
/// went to WhatsApp Desktop rather than WhatsApp Web.
#[tauri::command]
pub fn whatsapp_open_app(window: WebviewWindow) -> Result<bool, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    let chat = ctl().open_chat.clone();
    Ok(open_in_whatsapp(chat.as_deref()))
}

/// Enter or the send button in the island's card: the only way a message leaves Coucou.
#[tauri::command]
pub async fn whatsapp_send(window: WebviewWindow, chat: String, text: String, client_message_id: Option<String>) -> Result<bool, String> {
    only(&window, crate::island::WINDOW_LABEL)?;
    Ok(send(&chat, &text, client_message_id).await)
}

#[tauri::command]
pub fn whatsapp_ignore(window: WebviewWindow, chat: String) -> Result<(), String> {
    if window.label() != crate::island::WINDOW_LABEL {
        only(&window, crate::HUB_LABEL)?;
    }
    let chat = chat_from_entry(&chat).ok_or("not a chat")?;
    ignore(&chat);
    Ok(())
}

#[tauri::command]
pub fn whatsapp_unignore(window: WebviewWindow, chat: String) -> Result<(), String> {
    only(&window, crate::HUB_LABEL)?;
    {
        let mut c = ctl();
        c.prefs.ignored.retain(|x| x != &chat);
        prefs::save(&c.prefs);
    }
    changed();
    Ok(())
}

#[tauri::command]
pub fn whatsapp_settings(window: WebviewWindow) -> Result<SettingsView, String> {
    only(&window, crate::HUB_LABEL)?;
    Ok(ctl().settings_view())
}

/// The switches: on/off, mute groups, read receipts on opening.
#[tauri::command]
pub fn whatsapp_set_options(window: WebviewWindow, enabled: bool, mute_groups: bool, mark_read_on_open: bool) -> Result<(), String> {
    only(&window, crate::HUB_LABEL)?;
    let restart = {
        let mut c = ctl();
        let restart = c.prefs.enabled != enabled;
        c.prefs.enabled = enabled;
        c.prefs.mute_groups = mute_groups;
        c.prefs.mark_read_on_open = mark_read_on_open;
        prefs::save(&c.prefs);
        restart
    };
    if restart { settings_changed() } else { changed() }
    Ok(())
}

/// Advanced → Save: the gateway, its address and credential (None keeps the stored one, "" removes
/// it), the webhook's port, and GOWA started by Coucou.
#[tauri::command]
pub fn whatsapp_save_gateway(
    window: WebviewWindow,
    gateway: String,
    url: String,
    credential: Option<String>,
    port: u16,
    auto_start: bool,
    gowa_path: String,
) -> Result<(), String> {
    only(&window, crate::HUB_LABEL)?;
    let url = url.trim().to_string();
    if url.len() > 512 || credential.as_ref().is_some_and(|c| c.len() > 1024) {
        return Err("too long".into());
    }
    crate::secrets::set_internal(URL_KEY, &url)?;
    if let Some(credential) = &credential {
        crate::secrets::set_internal(CREDENTIAL_KEY, credential.trim())?;
    }
    {
        let mut c = ctl();
        c.url = url;
        if let Some(credential) = credential {
            c.has_credential = !credential.trim().is_empty();
        }
        let mut next = c.prefs.clone();
        next.gateway = gateway;
        if (1024..=65535).contains(&port) {
            next.port = port;
        }
        next.auto_start = auto_start;
        next.gowa_path = gowa_path;
        c.prefs = next.cleaned();
        prefs::save(&c.prefs);
    }
    settings_changed();
    Ok(())
}

#[tauri::command]
pub async fn whatsapp_test(window: WebviewWindow) -> Result<TestResult, String> {
    only(&window, crate::HUB_LABEL)?;
    Ok(test_connection().await)
}

/// "Install WhatsApp" / "Update": the one network call to GitHub, on this click only.
#[tauri::command]
pub fn whatsapp_install(window: WebviewWindow) -> Result<(), String> {
    only(&window, crate::HUB_LABEL)?;
    install();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, chat: &str, text: &str) -> Message {
        Message::new(id, chat, chat, text, gateway::now_ms())
    }

    fn fresh_ctl() -> Ctl {
        Ctl {
            prefs: Prefs::default(),
            url: String::new(),
            has_credential: false,
            pill_active: true,
            provider: None,
            generation: 0,
            link: LinkState::Off,
            webhook: WebhookState::Off,
            secret: String::new(),
            qr: None,
            qr_expiry: None,
            me: None,
            inbox: Inbox::default(),
            media_cache: media::Cache::default(),
            listener: None,
            ticker: None,
            tick: 0,
            refreshing: false,
            polling: false,
            backfilled: false,
            last_webhook: None,
            last_poll_ms: 0,
            naming: HashSet::new(),
            open_chat: None,
            rate: RateLimit::default(),
            failures: 0,
            down: false,
            sending: false,
            send_error: None,
            install: Step::Idle,
        }
    }

    #[test]
    fn only_alertable_messages_supply_a_preview() {
        let mut c = fresh_ctl();
        let mut m = msg("1", "33612345678@s.whatsapp.net", "new message");
        m.sender_name = "Marie".into();
        let (fresh, groups) = ingest(&mut c, vec![m]);
        assert_eq!(fresh, Some(PillEvent::Message {
            chat: "33612345678@s.whatsapp.net".into(),
            id: "1".into(),
            name: "Marie".into(),
            sender: "Marie".into(),
            text: "new message".into(),
            media: model::Media::None,
        }));
        assert!(groups.is_empty());
        // Open on screen: seen, not unread, not announced.
        c.open_chat = Some("33612345678@s.whatsapp.net".into());
        let (fresh, _) = ingest(&mut c, vec![msg("2", "33612345678@c.us", "again")]);
        assert_eq!(fresh, None);
        assert_eq!(c.inbox.conversations["33612345678@s.whatsapp.net"].unread, 0, "read on screen");
        assert_eq!(c.inbox.conversations["33612345678@s.whatsapp.net"].messages.len(), 2);
        c.open_chat = None;
        let (fresh, _) = ingest(&mut c, vec![msg("2b", "33612345678@s.whatsapp.net", "and again")]);
        assert!(matches!(fresh, Some(PillEvent::Message { sender, .. }) if sender == "Marie"),
            "the person still names the chat");
        // A muted group without a mention stays quiet, but is asked its name once.
        let (fresh, groups) = ingest(&mut c, vec![msg("3", "120363@g.us", "hi all")]);
        assert_eq!(fresh, None);
        assert_eq!(groups, ["120363@g.us"]);
        let (_, groups) = ingest(&mut c, vec![msg("4", "120363@g.us", "hi again")]);
        assert!(groups.is_empty(), "asked once");
        // The island only sees the visible conversations.
        let view = c.island_view();
        assert_eq!(view.conversations.len(), 1);
        assert_eq!(view.unread, 1);
        // Ignored: never shown again.
        c.prefs.ignored = vec!["33612345678@s.whatsapp.net".into()];
        let (fresh, _) = ingest(&mut c, vec![msg("5", "33612345678@s.whatsapp.net", "x")]);
        assert_eq!(fresh, None);
        assert!(c.island_view().conversations.is_empty());
    }

    #[test]
    fn errors_light_the_pill_on_the_second_failure_only() {
        let mut c = fresh_ctl();
        apply(&mut c, WaError::NotLoggedIn);
        assert_eq!((c.link.clone(), c.failures, c.down), (LinkState::NeedsQr, 0, false));
        apply(&mut c, WaError::Unauthorized);
        assert_eq!((c.failures, c.down), (1, false));
        apply(&mut c, WaError::Refused("NOPE".into()));
        assert_eq!((c.link.clone(), c.failures, c.down), (LinkState::Failed { detail: "NOPE".into() }, 2, true));
    }

    #[test]
    fn mark_read_sends_a_receipt_only_for_something_unread() {
        let mut c = fresh_ctl();
        ingest(&mut c, vec![msg("a", "336@s.whatsapp.net", "1"), msg("b", "336@s.whatsapp.net", "2")]);
        assert_eq!(mark_read(&mut c, "336@s.whatsapp.net"), Some(("336@s.whatsapp.net".into(), Some("b".into()))));
        assert_eq!(c.inbox.conversations["336@s.whatsapp.net"].unread, 0);
        assert_eq!(mark_read(&mut c, "336@s.whatsapp.net"), None, "nothing new: no receipt");
        assert_eq!(mark_read(&mut c, "999@s.whatsapp.net"), None);
    }

    #[test]
    fn the_gateways_secrets_never_reach_a_webview() {
        for key in [URL_KEY, CREDENTIAL_KEY, SECRET_KEY] {
            assert!(crate::secrets::is_internal(key), "{key}");
            assert!(!crate::secrets::KNOWN_KEYS.contains(&key), "{key}");
            assert!(crate::secrets::set(key, "x").is_err(), "{key}: secret_set must refuse it");
            assert!(!crate::secrets::present(key), "{key}");
        }
        assert_eq!(crate::secrets::INTERNAL_KEYS.iter().filter(|k| k.starts_with("whatsapp-")).count(), 3);
    }

    #[test]
    fn ignore_entries() {
        assert_eq!(chat_from_entry("+33 6 12 34 56 78").as_deref(), Some("33612345678@s.whatsapp.net"));
        assert_eq!(chat_from_entry(" 120363@g.us ").as_deref(), Some("120363@g.us"));
        assert_eq!(chat_from_entry("abc"), None);
        assert_eq!(chat_from_entry("a b@g.us"), None);
        assert_eq!(chat_from_entry(""), None);
    }

    #[test]
    fn the_arrow_opens_a_persons_chat_in_whatsapp_and_anything_else_as_it_is() {
        assert_eq!(app_link(Some("447700900123@s.whatsapp.net")), "whatsapp://send?phone=447700900123");
        assert_eq!(app_link(Some("447700900123:3@s.whatsapp.net")), "whatsapp://send?phone=447700900123");
        assert_eq!(app_link(Some("447700900123@c.us")), "whatsapp://send?phone=447700900123");
        assert_eq!(app_link(Some("120363012345678901@g.us")), "whatsapp://", "a group has no number");
        assert_eq!(app_link(Some("123456789012345@lid")), "whatsapp://", "a hidden number stays hidden");
        assert_eq!(app_link(Some("12@s.whatsapp.net")), "whatsapp://");
        assert_eq!(app_link(None), "whatsapp://");
        // Without the app, WhatsApp Web at the same chat.
        assert_eq!(web_link(Some("447700900123@s.whatsapp.net")), "https://web.whatsapp.com/send?phone=447700900123");
        assert_eq!(web_link(Some("120363012345678901@g.us")), "https://web.whatsapp.com");
        assert_eq!(web_link(None), "https://web.whatsapp.com");
    }

    #[test]
    fn views_say_codes_never_sentences() {
        let c = fresh_ctl();
        let json = serde_json::to_value(c.island_view()).unwrap();
        assert_eq!(json["link"]["state"], "off");
        let json = serde_json::to_value(c.settings_view()).unwrap();
        assert_eq!(json["webhook"]["state"], "off");
        assert_eq!(json["install"]["step"], "idle");
        assert_eq!(json["defaultUrl"], "http://127.0.0.1:3000");
        assert_eq!(serde_json::to_value(SendError::Refused { detail: "x".into() }).unwrap()["code"], "refused");
        assert_eq!(serde_json::to_value(WebhookState::PortBusy { port: 1 }).unwrap()["state"], "portBusy");
        assert_eq!(serde_json::to_value(LinkState::NeedsQr).unwrap()["state"], "needsQr");
        assert_eq!(serde_json::to_value(TestResult::Connected { who: "+1".into() }).unwrap()["result"], "connected");
    }
}
