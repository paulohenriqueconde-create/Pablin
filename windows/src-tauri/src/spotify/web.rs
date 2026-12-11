//! Spotify Web API access. The browser returns to an ephemeral loopback listener;
//! the PKCE verifier stays in Rust and credentials stay in the OS keyring.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url};
use ring::{digest, rand::{SecureRandom, SystemRandom}};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::LazyLock, thread, time::{Duration, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Mutex};

use super::loopback;

const AUTH_EVENT: &str = "spotify-auth";
const KEY: &str = "spotify-web-credential";
const AUTHORIZE: &str = "https://accounts.spotify.com/authorize";
const TOKEN: &str = "https://accounts.spotify.com/api/token";
const SEARCH: &str = "https://api.spotify.com/v1/search";
const ALBUMS: &str = "https://api.spotify.com/v1/albums";
const ARTISTS: &str = "https://api.spotify.com/v1/artists";
const DEVICES: &str = "https://api.spotify.com/v1/me/player/devices";
const PLAY: &str = "https://api.spotify.com/v1/me/player/play";
const SCOPES: &str = "user-read-playback-state user-modify-playback-state";
const SEARCH_LIMIT: usize = 6;
const ALBUM_TRACK_LIMIT: usize = 30;
const ARTIST_LIMIT: usize = 10;
const PLAY_TRACK_LIMIT: usize = 100;

static HTTP: LazyLock<Option<Client>> = LazyLock::new(|| {
    Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
});
static AUTH: Mutex<Auth> = Mutex::const_new(Auth {
    credential: None,
    loaded: false,
    pending: None,
    generation: 0,
    error: None,
});

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    connected: bool,
    pending: bool,
    client_id: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Credential {
    client_id: String,
    access_token: String,
    refresh_token: String,
    expires_at: u64,
}

struct Pending {
    client_id: String,
    verifier: String,
    state: String,
    exchanging: bool,
    // Dropping this attempt wakes the listener thread if it is still accepting.
    _cancel_listener: oneshot::Sender<()>,
}

struct Auth {
    credential: Option<Credential>,
    loaded: bool,
    pending: Option<Pending>,
    generation: u64,
    error: Option<String>,
}

impl Auth {
    fn load(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        if let Some(stored) = crate::secrets::get_internal(KEY) {
            match serde_json::from_str(&stored) {
                Ok(credential) => self.credential = Some(credential),
                Err(_) => self.error = Some("credential_store".into()),
            }
        }
    }

    fn store(&mut self, credential: Credential) -> Result<(), String> {
        let stored = serde_json::to_string(&credential).map_err(|_| "credential_store")?;
        crate::secrets::set_internal(KEY, &stored).map_err(|_| "credential_store")?;
        self.credential = Some(credential);
        Ok(())
    }

    fn expire(&mut self) {
        if let Some(credential) = self.credential.as_mut() {
            credential.access_token.clear();
            credential.refresh_token.clear();
            credential.expires_at = 0;
            if let Ok(stored) = serde_json::to_string(credential) {
                let _ = crate::secrets::set_internal(KEY, &stored);
            }
        }
        self.error = Some("auth_expired".into());
    }
}

fn notify(app: &AppHandle) {
    let _ = app.emit(AUTH_EVENT, ());
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn nonce(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0; bytes];
    SystemRandom::new().fill(&mut buffer).map_err(|_| "auth_failed")?;
    Ok(URL_SAFE_NO_PAD.encode(buffer))
}

pub(super) async fn status() -> AuthStatus {
    let mut auth = AUTH.lock().await;
    auth.load();
    AuthStatus {
        connected: auth.credential.as_ref().is_some_and(|c| !c.refresh_token.is_empty()),
        pending: auth.pending.is_some(),
        client_id: auth.pending.as_ref().map(|p| p.client_id.clone())
            .or_else(|| auth.credential.as_ref().map(|c| c.client_id.clone())),
        error: auth.error.clone(),
    }
}

pub(super) async fn start(app: &AppHandle, client_id: String) -> Result<(), String> {
    let client_id = client_id.trim().to_owned();
    if !(16..=64).contains(&client_id.len()) || !client_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("invalid_client".into());
    }
    let verifier = nonce(48)?;
    let state = nonce(24)?;
    let challenge = URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()).as_ref());
    let mut url = Url::parse(AUTHORIZE).map_err(|_| "auth_failed")?;
    let (cancel_listener, cancelled) = oneshot::channel();
    let (listener, redirect_uri) = {
        let mut auth = AUTH.lock().await;
        auth.load();
        if auth.pending.is_some() {
            return Err("auth_pending".into());
        }
        let (listener, redirect_uri) = loopback::bind()?;
        url.query_pairs_mut().extend_pairs([
            ("client_id", client_id.as_str()), ("response_type", "code"), ("redirect_uri", redirect_uri.as_str()),
            ("code_challenge_method", "S256"), ("code_challenge", challenge.as_str()),
            ("state", state.as_str()), ("scope", SCOPES),
        ]);
        auth.pending = Some(Pending {
            client_id, verifier, state: state.clone(), exchanging: false, _cancel_listener: cancel_listener,
        });
        auth.error = None;
        (listener, redirect_uri)
    };
    let handle = app.clone();
    let waiting_state = state.clone();
    let worker = thread::Builder::new().name("spotify-oauth-loopback".into()).spawn(move || {
        let served = loopback::serve(listener, &redirect_uri, &waiting_state, cancelled, |code| {
            let (reply, outcome) = oneshot::channel();
            let app = handle.clone();
            let state = waiting_state.clone();
            let redirect_uri = redirect_uri.clone();
            tauri::async_runtime::spawn(async move {
                let _ = reply.send(complete(app, state, redirect_uri, code).await);
            });
            outcome
        });
        if let Err(reason) = served {
            tauri::async_runtime::spawn(async move { finish_waiting(&handle, &waiting_state, reason).await });
        }
    });
    if worker.is_err() {
        finish_waiting(app, &state, "link_unavailable").await;
        return Err("link_unavailable".into());
    }
    notify(app);

    #[cfg(windows)]
    let opened = tauri::async_runtime::spawn_blocking(move || crate::platform::open_shell_target(url.as_str()))
        .await.unwrap_or(false);
    #[cfg(not(windows))]
    let opened = {
        crate::platform::open_url(url.as_str());
        true
    };
    if !opened {
        finish_waiting(app, &state, "browser_failed").await;
        return Err("browser_failed".into());
    }

    Ok(())
}

async fn finish_waiting(app: &AppHandle, state: &str, reason: &str) {
    let mut auth = AUTH.lock().await;
    if auth.pending.as_ref().is_some_and(|p| p.state == state && !p.exchanging) {
        auth.pending = None;
        auth.error = Some(reason.into());
        notify(app);
    }
}

pub(super) async fn disconnect(app: &AppHandle) -> Result<(), String> {
    let mut auth = AUTH.lock().await;
    auth.pending = None;
    if crate::secrets::set_internal(KEY, "").is_err() {
        auth.error = Some("credential_store".into());
        notify(app);
        return Err("credential_store".into());
    }
    auth.credential = None;
    auth.error = None;
    auth.generation += 1;
    auth.loaded = true;
    notify(app);
    Ok(())
}

async fn complete(app: AppHandle, state: String, redirect_uri: String, code: Result<String, &'static str>) -> Result<(), String> {
    let attempt = {
        let mut auth = AUTH.lock().await;
        auth.pending.as_mut().filter(|pending| pending.state == state && !pending.exchanging).map(|pending| {
            pending.exchanging = true;
            (pending.client_id.clone(), std::mem::take(&mut pending.verifier))
        })
    };
    let Some((client_id, verifier)) = attempt else {
        return Err("access_denied".into());
    };
    let result = match code {
        Ok(code) => exchange(&client_id, &verifier, &code, &redirect_uri).await,
        Err(error) => Err(error.into()),
    };
    let mut auth = AUTH.lock().await;
    if !auth.pending.as_ref().is_some_and(|pending| pending.state == state) {
        return Err("access_denied".into());
    }
    auth.pending = None;
    let saved = result.and_then(|credential| auth.store(credential));
    if saved.is_ok() {
        auth.generation += 1;
    }
    auth.error = saved.as_ref().err().cloned();
    notify(&app);
    saved
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

impl Token {
    fn credential(self, client_id: String, previous_refresh: Option<&str>) -> Result<Credential, String> {
        let refresh_token = self.refresh_token.filter(|token| !token.is_empty())
            .or_else(|| previous_refresh.map(str::to_owned)).ok_or("auth_failed")?;
        if self.access_token.is_empty() || self.expires_in == 0 {
            return Err("auth_failed".into());
        }
        Ok(Credential {
            client_id,
            access_token: self.access_token,
            refresh_token,
            expires_at: now_secs().saturating_add(self.expires_in),
        })
    }
}

async fn exchange(client_id: &str, verifier: &str, code: &str, redirect_uri: &str) -> Result<Credential, String> {
    let http = HTTP.as_ref().ok_or("network")?;
    let response = http.post(TOKEN).form(&[
        ("grant_type", "authorization_code"), ("client_id", client_id), ("code", code),
        ("redirect_uri", redirect_uri), ("code_verifier", verifier),
    ]).send().await.map_err(|_| "network")?;
    read_token(response, false).await?.credential(client_id.to_owned(), None)
}

#[derive(Deserialize)]
struct TokenError {
    error: String,
}

async fn read_token(response: Response, refreshing: bool) -> Result<Token, String> {
    let status = response.status();
    if status.is_success() {
        return response.json().await.map_err(|_| "auth_failed".into());
    }
    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        return Err(response_error(response, "network").await);
    }
    let error = response.json::<TokenError>().await.ok();
    match error.as_ref().map(|error| error.error.as_str()) {
        Some("invalid_grant") if refreshing => Err("auth_expired".into()),
        Some("invalid_client") => Err("invalid_client".into()),
        _ => Err("auth_failed".into()),
    }
}

struct Api {
    http: &'static Client,
    generation: u64,
}

impl Api {
    async fn new() -> Result<Self, String> {
        let mut auth = AUTH.lock().await;
        auth.load();
        Ok(Self { http: HTTP.as_ref().ok_or("network")?, generation: auth.generation })
    }

    async fn access_token(&self, rejected: Option<&str>) -> Result<String, String> {
        let mut auth = AUTH.lock().await;
        if self.generation != auth.generation {
            return Err("not_connected".into());
        }
        let credential = auth.credential.as_ref().ok_or("not_connected")?;
        if credential.refresh_token.is_empty() {
            return Err("auth_expired".into());
        }
        if credential.expires_at > now_secs().saturating_add(30)
            && rejected != Some(credential.access_token.as_str())
        {
            return Ok(credential.access_token.clone());
        }
        // Serialize refreshes so concurrent searches never reuse a rotated token.
        let response = self.http.post(TOKEN).form(&[
            ("grant_type", "refresh_token"), ("client_id", credential.client_id.as_str()),
            ("refresh_token", credential.refresh_token.as_str()),
        ]).send().await.map_err(|_| "network")?;
        let fresh = match read_token(response, true).await {
            Ok(fresh) => fresh,
            Err(error) => {
                if error == "auth_expired" {
                    auth.expire();
                }
                return Err(error);
            }
        };
        let credential = fresh.credential(credential.client_id.clone(), Some(&credential.refresh_token))?;
        let access = credential.access_token.clone();
        auth.store(credential)?;
        Ok(access)
    }

    async fn request(&self, request: RequestBuilder) -> Result<Response, String> {
        let retry = request.try_clone().ok_or("network")?;
        let access = self.access_token(None).await?;
        let response = request.bearer_auth(&access).send().await.map_err(|_| "network")?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        let fresh = self.access_token(Some(&access)).await?;
        let response = retry.bearer_auth(&fresh).send().await.map_err(|_| "network")?;
        if response.status() == StatusCode::UNAUTHORIZED {
            let mut auth = AUTH.lock().await;
            if auth.generation == self.generation && auth.credential.as_ref().is_some_and(|c| c.access_token == fresh) {
                auth.expire();
            }
            return Err("auth_expired".into());
        }
        Ok(response)
    }
}

#[derive(Deserialize)]
struct ApiError {
    error: ApiErrorBody,
}

#[derive(Deserialize)]
struct ApiErrorBody {
    reason: Option<String>,
    message: Option<String>,
}

async fn response_error(response: Response, fallback: &str) -> String {
    let status = response.status();
    if status.is_server_error() {
        return "network".into();
    }
    let error = response.json::<ApiError>().await.ok().map(|body| body.error);
    let reason = error.as_ref().and_then(|body| body.reason.as_deref());
    let message = error.as_ref().and_then(|body| body.message.as_deref()).unwrap_or_default();
    match (status, reason) {
        (StatusCode::TOO_MANY_REQUESTS, Some("QUOTA_EXCEEDED")) => "quota_exceeded",
        (StatusCode::TOO_MANY_REQUESTS, _) => "rate_limited",
        (StatusCode::FORBIDDEN, Some("PREMIUM_REQUIRED")) => "premium_required",
        (StatusCode::FORBIDDEN, _) if message.to_ascii_lowercase().contains("premium required") => "premium_required",
        (StatusCode::FORBIDDEN, _) => "forbidden",
        (StatusCode::NOT_FOUND, Some("NO_ACTIVE_DEVICE")) => "no_active_device",
        (StatusCode::NOT_FOUND, None) if fallback == "play_failed" => "no_active_device",
        _ => fallback,
    }.into()
}

#[derive(Clone, Deserialize, Serialize)]
pub struct SpotifyImage {
    url: String,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ArtistRef {
    id: String,
    uri: String,
    name: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Album {
    id: String,
    uri: String,
    name: String,
    #[serde(default)]
    artists: Vec<ArtistRef>,
    #[serde(default)]
    images: Vec<SpotifyImage>,
    #[serde(default)]
    release_date: String,
}

impl Album {
    fn validated(mut self) -> Option<Self> {
        if spotify_uri(&self.uri) != Some(("album", self.id.as_str())) {
            return None;
        }
        retain_artists(&mut self.artists);
        self.images.retain(|image| cover_url(&image.url));
        Some(self)
    }
}

#[derive(Deserialize, Serialize)]
pub struct Artist {
    id: String,
    uri: String,
    name: String,
    #[serde(default)]
    images: Vec<SpotifyImage>,
    #[serde(default)]
    genres: Vec<String>,
}

impl Artist {
    fn validated(mut self) -> Option<Self> {
        if spotify_uri(&self.uri) != Some(("artist", self.id.as_str())) {
            return None;
        }
        self.images.retain(|image| cover_url(&image.url));
        Some(self)
    }
}

#[derive(Serialize)]
pub struct CatalogTrack {
    id: String,
    uri: String,
    name: String,
    artists: Vec<ArtistRef>,
    album_uri: String,
    album: Album,
}

#[derive(Deserialize)]
struct TrackData {
    id: Option<String>,
    uri: String,
    name: String,
    #[serde(default)]
    artists: Vec<ArtistRef>,
    album: Option<Album>,
}

impl TrackData {
    fn into_track(mut self, parent: Option<&Album>) -> Option<CatalogTrack> {
        let id = self.id?;
        if spotify_uri(&self.uri) != Some(("track", id.as_str())) {
            return None;
        }
        let album = match parent {
            Some(album) => album.clone(),
            None => self.album?.validated()?,
        };
        retain_artists(&mut self.artists);
        Some(CatalogTrack {
            id, uri: self.uri, name: self.name, artists: self.artists,
            album_uri: album.uri.clone(), album,
        })
    }
}

#[derive(Default, Serialize)]
pub struct Search {
    tracks: Vec<CatalogTrack>,
    albums: Vec<Album>,
    artists: Vec<Artist>,
}

#[derive(Serialize)]
pub struct AlbumDetail {
    album: Album,
    tracks: Vec<CatalogTrack>,
}

#[derive(Serialize)]
pub struct ArtistOverview {
    artist: Artist,
    top_tracks: Vec<CatalogTrack>,
    albums: Vec<Album>,
    top_tracks_unavailable: bool,
}

#[derive(Deserialize)]
struct SearchResponse {
    tracks: Option<Page<TrackData>>,
    albums: Option<Page<Album>>,
    artists: Option<Page<Artist>>,
}

#[derive(Deserialize)]
struct Page<T> {
    items: Vec<Option<T>>,
    next: Option<String>,
}

impl<T> Page<T> {
    fn into_items(self) -> impl Iterator<Item = T> {
        self.items.into_iter().flatten()
    }
}

fn spotify_id(id: &str) -> bool {
    id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn spotify_uri(uri: &str) -> Option<(&str, &str)> {
    let (kind, id) = uri.strip_prefix("spotify:")?.split_once(':')?;
    spotify_id(id).then_some((kind, id))
}

fn is_playback_context(uri: &str) -> bool {
    matches!(spotify_uri(uri), Some(("album" | "artist" | "playlist", _)))
}

fn retain_artists(artists: &mut Vec<ArtistRef>) {
    artists.retain(|artist| spotify_uri(&artist.uri) == Some(("artist", artist.id.as_str())));
}

fn cover_url(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| {
        url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none()
            && matches!(url.host_str(), Some("i.scdn.co" | "image-cdn-ak.spotifycdn.com"))
    })
}

async fn read_json<T: DeserializeOwned>(response: Response, failure: &str) -> Result<T, String> {
    if !response.status().is_success() {
        return Err(response_error(response, failure).await);
    }
    response.json().await.map_err(|_| failure.into())
}

pub(super) async fn search(query: &str) -> Result<Search, String> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Search::default());
    }
    if query.chars().count() > 250 {
        return Err("query_too_long".into());
    }
    let api = Api::new().await?;
    let limit = SEARCH_LIMIT.to_string();
    let response = api.request(api.http.get(SEARCH).query(&[
        ("q", query), ("type", "track,album,artist"), ("limit", limit.as_str()),
    ])).await?;
    let data: SearchResponse = read_json(response, "search_failed").await?;
    Ok(Search {
        tracks: data.tracks.into_iter().flat_map(Page::into_items).filter_map(|track| track.into_track(None)).take(SEARCH_LIMIT).collect(),
        albums: data.albums.into_iter().flat_map(Page::into_items).filter_map(Album::validated).take(SEARCH_LIMIT).collect(),
        artists: data.artists.into_iter().flat_map(Page::into_items).filter_map(Artist::validated).take(SEARCH_LIMIT).collect(),
    })
}

async fn read_album(api: &Api, id: &str) -> Result<Album, String> {
    let response = api.request(api.http.get(format!("{ALBUMS}/{id}"))).await?;
    let album: Album = read_json(response, "album_failed").await?;
    album.validated().ok_or_else(|| "album_failed".into())
}

async fn read_album_tracks(api: &Api, id: &str) -> Result<Vec<TrackData>, String> {
    let endpoint = format!("{ALBUMS}/{id}/tracks");
    let request = |limit, offset| api.http.get(&endpoint).query(&[("limit", limit), ("offset", offset)]);
    let mut page_limit = ALBUM_TRACK_LIMIT;
    let mut response = api.request(request(page_limit, 0)).await?;
    if response.status() == StatusCode::BAD_REQUEST {
        // Some app tiers may enforce a smaller limit than the reference.
        page_limit = 10;
        response = api.request(request(page_limit, 0)).await?;
    }
    let mut page: Page<TrackData> = read_json(response, "album_failed").await?;
    let mut offset = 0;
    let mut tracks = Vec::new();
    loop {
        let count = page.items.len().min(ALBUM_TRACK_LIMIT - offset);
        let has_next = page.next.is_some();
        tracks.extend(page.items.into_iter().take(count).flatten());
        offset += count;
        if !has_next || count == 0 || offset == ALBUM_TRACK_LIMIT {
            break;
        }
        let response = api.request(request(page_limit.min(ALBUM_TRACK_LIMIT - offset), offset)).await?;
        page = read_json(response, "album_failed").await?;
    }
    Ok(tracks)
}

pub(super) async fn album_tracks(id: &str) -> Result<AlbumDetail, String> {
    if !spotify_id(id) {
        return Err("album_failed".into());
    }
    let api = Api::new().await?;
    let (album, tracks) = tokio::try_join!(read_album(&api, id), read_album_tracks(&api, id))?;
    let tracks = tracks.into_iter().filter_map(|track| track.into_track(Some(&album))).collect();
    Ok(AlbumDetail { album, tracks })
}

async fn read_artist(api: &Api, id: &str) -> Result<Artist, String> {
    let response = api.request(api.http.get(format!("{ARTISTS}/{id}"))).await?;
    let artist: Artist = read_json(response, "artist_failed").await?;
    artist.validated().ok_or_else(|| "artist_failed".into())
}

#[derive(Deserialize)]
struct TopTracks {
    tracks: Vec<Option<TrackData>>,
}

async fn artist_top_tracks(api: &Api, id: &str) -> Result<Option<Vec<CatalogTrack>>, String> {
    let endpoint = format!("{ARTISTS}/{id}/top-tracks");
    let mut response = api.request(api.http.get(&endpoint).query(&[("market", "from_token")])).await?;
    if response.status() == StatusCode::BAD_REQUEST {
        // When no market is sent, Spotify uses the authorized user's account market.
        response = api.request(api.http.get(&endpoint)).await?;
    }
    if matches!(response.status(), StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
        | StatusCode::METHOD_NOT_ALLOWED | StatusCode::GONE | StatusCode::NOT_IMPLEMENTED) {
        return Ok(None);
    }
    let data: TopTracks = read_json(response, "artist_failed").await?;
    Ok(Some(data.tracks.into_iter().flatten().filter_map(|track| track.into_track(None)).take(ARTIST_LIMIT).collect()))
}

async fn artist_albums(api: &Api, id: &str) -> Result<Vec<Album>, String> {
    let limit = ARTIST_LIMIT.to_string();
    let response = api.request(api.http.get(format!("{ARTISTS}/{id}/albums")).query(&[
        ("include_groups", "album,single"), ("limit", limit.as_str()),
    ])).await?;
    let page: Page<Album> = read_json(response, "artist_failed").await?;
    Ok(page.into_items().filter_map(Album::validated).take(ARTIST_LIMIT).collect())
}

pub(super) async fn artist_overview(id: &str) -> Result<ArtistOverview, String> {
    if !spotify_id(id) {
        return Err("artist_failed".into());
    }
    let api = Api::new().await?;
    let (artist, top_tracks, albums) = tokio::try_join!(
        read_artist(&api, id), artist_top_tracks(&api, id), artist_albums(&api, id),
    )?;
    Ok(ArtistOverview {
        artist, top_tracks_unavailable: top_tracks.is_none(), top_tracks: top_tracks.unwrap_or_default(), albums,
    })
}

#[derive(Deserialize)]
struct Devices {
    devices: Vec<Device>,
}

#[derive(Deserialize)]
struct Device {
    id: Option<String>,
    name: Option<String>,
    is_active: bool,
    is_restricted: bool,
    #[serde(rename = "type")]
    kind: String,
}

async fn play(api: &Api, body: Value) -> Result<(), String> {
    let response = api.request(api.http.get(DEVICES)).await?;
    let devices: Devices = read_json(response, "play_failed").await?;
    // Explicitly target a desktop, even when a phone or speaker is active.
    let mut computers = devices.devices.iter().filter(|device| {
        !device.is_restricted && device.kind.eq_ignore_ascii_case("computer")
            && device.id.as_ref().is_some_and(|id| !id.is_empty())
            && device.name.as_ref().is_none_or(|name| !name.to_ascii_lowercase().starts_with("web player"))
    });
    let device = computers.clone().find(|device| device.is_active).or_else(|| computers.next());
    let device_id = device.and_then(|device| device.id.as_deref()).ok_or("no_active_device")?;
    let response = api.request(api.http.put(PLAY).query(&[("device_id", device_id)]).json(&body)).await?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(response_error(response, "play_failed").await)
    }
}

pub(super) async fn play_track(track_uri: &str, context_uri: Option<&str>) -> Result<(), String> {
    if !matches!(spotify_uri(track_uri), Some(("track", _)))
        || context_uri.is_some_and(|uri| !is_playback_context(uri))
    {
        return Err("play_failed".into());
    }
    let api = Api::new().await?;
    let body = match context_uri {
        Some(uri) => if let Some(("artist", id)) = spotify_uri(uri) {
            // Spotify accepts a track offset only in an album or playlist. For an
            // artist, rotate the published list so it starts at the selected track.
            let mut uris: Vec<_> = artist_top_tracks(&api, id).await?.ok_or("top_tracks_unavailable")?
                .into_iter().map(|track| track.uri).collect();
            let index = uris.iter().position(|uri| uri == track_uri).ok_or("play_failed")?;
            uris.rotate_left(index);
            json!({"uris": uris})
        } else {
            json!({"context_uri": uri, "offset": {"uri": track_uri}})
        },
        None => json!({"uris": [track_uri]}),
    };
    play(&api, body).await
}

pub(super) async fn play_context(uri: &str) -> Result<(), String> {
    if !is_playback_context(uri) {
        return Err("play_failed".into());
    }
    let api = Api::new().await?;
    play(&api, json!({"context_uri": uri})).await
}

pub(super) async fn play_tracks(uris: Vec<String>) -> Result<(), String> {
    if uris.is_empty() || uris.len() > PLAY_TRACK_LIMIT
        || uris.iter().any(|uri| !matches!(spotify_uri(uri), Some(("track", _)))) {
        return Err("play_failed".into());
    }
    let api = Api::new().await?;
    play(&api, json!({"uris": uris})).await
}
