// The Spotify card — DOM port of SpotifyCardView (SpotifyViews.swift)
// and the shared now-playing pieces (NowPlayingViews.swift).
//
// What it shows comes from src-tauri/src/spotify.rs (MPRIS on Linux, the
// system media controls on Windows) through
// island/spotify.ts. A click changes the page's copy at once and Spotify
// confirms it, as the Mac's controller does.

import { h, svg, clear, dot } from "./dom";
import { ICONS } from "./icons";
import { Bridge } from "../core/bridge";
import { State } from "../core/state";
import {
  SPOTIFY_GREEN, SPOTIFY_ID, Spotify, currentArtwork, formatTime, isAd, spotifyPosition, volumeLevel, withPlaying,
  type CompactMedia,
  type SpotifyAlbum, type SpotifyAlbumDetail, type SpotifyArtistOverview, type SpotifyArtistRef, type SpotifyImage,
  type SpotifySearchResults, type SpotifySearchTrack, type SpotifyTrack, type SpotifyVolume, type SpotifyVolumeChange,
} from "../core/spotify";
import { pillDefinition } from "../core/pills";
import { N_, t, tl } from "../i18n/i18n";
import { planCardOpen } from "./usage";
import { createServiceMochi } from "../mochi/service-bots";

// ── Playback controls ───────────────────────────────────────────────────────

export function buildSystemMediaCard(current: () => CompactMedia | null) {
  const title = h("strong");
  const artist = h("span", { class: "dim" });
  const feedback = h("p", { role: "status" });
  const previous = button(ICONS.backward, tl("Previous track"), "previous");
  const toggle = button(ICONS.pause, tl("Pause"), "playPause");
  const next = button(ICONS.forward, tl("Next track"), "next");
  const el = h("div", { class: "int-card system-media-card" },
    h("div", { class: "np-text" }, title, artist),
    h("div", { class: "np-buttons" }, previous, toggle, next),
    feedback,
  );

  function button(icon: string, label: ReturnType<typeof tl>, action: "previous" | "playPause" | "next") {
    return h("button", { class: "icon-btn", type: "button", title: label, "aria-label": label,
      onclick: async () => {
        const media = current();
        if (!media) return;
        feedback.textContent = "";
        const changed = await Bridge.compactMediaControl(media.source, action);
        if (!changed && current()?.source === media.source) feedback.textContent = t("Media control unavailable");
      },
    }, svg(icon, 16));
  }

  return { el, sync() {
    const media = current();
    title.textContent = media?.title ?? t("No active media session");
    artist.textContent = media?.artist ?? "";
    for (const control of [previous, toggle, next]) control.disabled = !media;
    const label = media?.playing ? t("Pause") : t("Play");
    if (toggle.title !== label) {
      toggle.title = label;
      toggle.setAttribute("aria-label", label);
      toggle.replaceChildren(svg(media?.playing ? ICONS.pause : ICONS.play, 16));
    }
  } };
}

/** Play/pause, at once on the page, then in Spotify (SpotifyController.playPause). */
export function togglePlay() {
  const s = Spotify.state;
  if (!s.running) return;
  Spotify.state = withPlaying(s, !s.playing, Date.now());
  State.notify();
  void Bridge.spotifyControl("playPause");
}

function seek(seconds: number) {
  const s = Spotify.state;
  const track = s.track;
  if (!s.running || !track || isAd(track)) return;
  const target = Math.min(Math.max(0, seconds), Math.max(0, track.duration - 1));
  Spotify.state = { ...s, position: target, positionAt: Date.now() };
  State.notify();
  void Bridge.spotifyControl("seek", target);
}

function setFlag(which: "shuffle" | "repeat", on: boolean) {
  if (!Spotify.state.running) return;
  Spotify.state = { ...Spotify.state, [which]: on };
  State.notify();
  void Bridge.spotifyControl(which, on ? 1 : 0);
}

// ── Card (overview left card) ─────────────────────────────────────────────────

/**
 * NowPlayingBar: a grey track whose filled part turns green and grows a knob
 * under the pointer; drag or click anywhere on it.
 */
class NowPlayingBar {
  readonly el: HTMLElement;
  private fill: HTMLElement;
  private knob: HTMLElement;
  private hovering = false;
  private dragging = false;
  private fraction = 0;
  enabled = true;
  private onChange: (f: number) => void;
  private onCommit: (f: number) => void;

  constructor(onChange: (f: number) => void, onCommit: (f: number) => void) {
    this.onChange = onChange;
    this.onCommit = onCommit;
    this.fill = h("i", { class: "np-fill" });
    this.knob = h("i", { class: "np-knob" });
    this.fill.style.background = "#C5C8CD";
    this.el = h("div", { class: "np-bar" }, h("i", { class: "np-track" }), this.fill, this.knob);
    this.el.addEventListener("mouseenter", () => {
      this.hovering = true;
      this.paint();
    });
    this.el.addEventListener("mouseleave", () => {
      this.hovering = false;
      this.paint();
    });
    this.el.addEventListener("pointerdown", (e) => {
      if (!this.enabled || e.button !== 0) return;
      e.stopPropagation();
      this.dragging = true;
      try {
        this.el.setPointerCapture(e.pointerId);
      } catch {
        /* capture is a nicety */
      }
      this.onChange(this.at(e.clientX));
      this.paint();
    });
    this.el.addEventListener("pointermove", (e) => {
      if (this.dragging) this.onChange(this.at(e.clientX));
    });
    const end = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.onCommit(this.at(e.clientX));
      this.paint();
    };
    this.el.addEventListener("pointerup", end);
    this.el.addEventListener("pointercancel", end);
  }

  get active(): boolean {
    return this.enabled && (this.hovering || this.dragging);
  }

  private at(clientX: number): number {
    const r = this.el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
  }

  set(fraction: number) {
    this.fraction = Math.min(1, Math.max(0, fraction));
    this.paint();
  }

  private paint() {
    const active = this.active;
    this.el.classList.toggle("active", active);
    const pct = `${this.fraction * 100}%`;
    this.fill.style.width = pct;
    this.fill.style.background = active ? SPOTIFY_GREEN : "#C5C8CD";
    this.knob.style.left = `clamp(0px, calc(${pct} - 4.5px), calc(100% - 9px))`;
  }
}

/** NowPlayingIconButton: an icon that brightens under the pointer. */
function iconButton(icon: string, size: number, stroke: number, onClick: () => void): HTMLElement {
  const b = h("button", { class: "np-icon" }, svg(icon, size, stroke ? { stroke } : {}));
  b.addEventListener("click", onClick);
  return b;
}

export interface SpotifyCardHost {
  el: HTMLElement;
  sync(): void;
}

export interface SpotifyCardCallbacks {
  keyboard?(on: boolean): void;
  holdOpen?(on: boolean): void;
  openSettings?(): void;
}

function spotifyErrorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spotifyErrorLabel(code: string, operation: "search" | "playback" | "album" | "artist"): string {
  switch (code) {
    case "not_connected": return t("Connect your Spotify account in Settings to search and play tracks.");
    case "auth_expired": return t("Spotify authorization expired. Connect again.");
    case "premium_required": return t("Spotify Premium is required for playback.");
    case "no_active_device": return t("No Spotify Desktop device is available for playback.");
    case "rate_limited": return t("Spotify is receiving too many requests. Try again shortly.");
    case "forbidden": return t("Spotify refused access. Check the accounts authorized for your app.");
    default:
      switch (operation) {
        case "album": return t("Could not load the album.");
        case "artist": return t("Could not load the artist.");
        case "playback": return t("Could not start Spotify playback.");
        case "search": return t("Could not search Spotify.");
      }
  }
}

const emptyCatalog: SpotifySearchResults = { tracks: [], albums: [], artists: [] };
const searchCategories = ["tracks", "albums", "artists"] as const;
type SearchCategory = typeof searchCategories[number];

type CatalogPage = (
  | { kind: "album"; item: SpotifyAlbum; detail: SpotifyAlbumDetail | null }
  | { kind: "artist"; item: SpotifyArtistRef; images: SpotifyImage[]; detail: SpotifyArtistOverview | null }
) & { error: string | null; scroll: number };

// Spotify's monochrome mark from Simple Icons, used for catalog attribution.
const spotifyMark = "M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.1-10.56-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.3 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141 4.38-1.319 9.78-.659 13.5 1.621.36.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.3c-.6.18-1.2-.18-1.38-.72-.18-.6.18-1.2.72-1.38 4.26-1.26 11.28-1.02 15.72 1.62.54.3.72 1.02.42 1.56-.299.421-1.02.599-1.559.3z";

/** SpotifyCardView: now playing, search, or the idle card (not playing / not installed). */
export function buildSpotifyCard(callbacks: SpotifyCardCallbacks = {}): SpotifyCardHost {
  const green = SPOTIFY_GREEN;

  // Now playing: artwork row, progress row, controls row.
  const art = h("div", { class: "np-art" });
  const artImg = h("img", { alt: "", draggable: "false" }) as HTMLImageElement;
  const artNote = svg(ICONS.musicNote, 16);
  artNote.style.color = `${green}b3`;
  art.append(artNote, artImg);
  art.addEventListener("click", () => void Bridge.spotifyOpen());
  const title = h("span", { class: "np-title" });
  const subtitle = h("div", { class: "np-sub" });
  const playingMochi = createServiceMochi("spotify", 18);
  const playingMark = h("span", {}, playingMochi);
  const openSearchBtn = h("button", {
    type: "button",
    class: "np-icon np-search-trigger",
    title: tl("Search Spotify"),
    "aria-label": tl("Search Spotify"),
    onclick: () => setSearch(true),
  }, svg(ICONS.magnifier, 11));
  const head = h("div", { class: "np-head" },
    art,
    h("div", { class: "np-text" }, h("div", { class: "np-title-row" }, playingMark, title), subtitle),
    openSearchBtn,
  );

  let dragFraction: number | null = null;
  const elapsed = h("span", { class: "np-time elapsed" });
  const remaining = h("span", { class: "np-time remaining" });
  const progress = new NowPlayingBar(
    (f) => {
      dragFraction = f;
      paintProgress();
    },
    (f) => {
      const d = Spotify.state.track?.duration ?? 0;
      dragFraction = null;
      seek(f * d);
    },
  );
  const progressRow = h("div", { class: "np-progress" }, elapsed, progress.el, remaining);

  const shuffle = iconButton(ICONS.shuffle, 10, 2.2, () => setFlag("shuffle", !Spotify.state.shuffle));
  const prev = iconButton(ICONS.backward, 11, 0, () => void Bridge.spotifyControl("previous"));
  const next = iconButton(ICONS.forward, 11, 0, () => void Bridge.spotifyControl("next"));
  const repeat = iconButton(ICONS.repeat, 10, 2.2, () => setFlag("repeat", !Spotify.state.repeat));
  prev.style.color = "#C5C8CD";
  next.style.color = "#C5C8CD";
  const play = h("button", { class: "np-play", onclick: togglePlay });
  const volIcon = h("button", { type: "button", class: "np-vol-icon", onclick: toggleMute });
  const volume = new NowPlayingBar(setVolume, setVolume);
  volume.el.setAttribute("role", "slider");
  volume.el.setAttribute("aria-valuemin", "0");
  volume.el.setAttribute("aria-valuemax", "100");
  const volumeBox = h("div", { class: "np-volume" }, volIcon, volume.el);
  volumeBox.addEventListener("pointerenter", refreshVolume);
  volumeBox.addEventListener("focusin", refreshVolume);
  volume.el.addEventListener("keydown", (event) => {
    const level = currentVolume()?.level;
    if (level == null) return;
    const values: Record<string, number> = { ArrowLeft: level - 5, ArrowDown: level - 5, ArrowRight: level + 5, ArrowUp: level + 5, Home: 0, End: 100 };
    if (!Object.hasOwn(values, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setVolume(values[event.key] / 100);
  });
  const controls = h("div", { class: "np-controls" },
    h("div", { class: "np-buttons" }, shuffle, prev, play, next, repeat),
    h("div", { class: "grow" }),
    volumeBox,
  );
  const playingEl = h("div", { class: "np-card" }, head, progressRow, controls);

  // Idle: the same layout as the other idle cards.
  // Keep idleAction as the first button for keyboard/test predictability; Search sits after it.
  const idleDot = dot("#22C55E", 5);
  const idleText = h("span");
  const idleAction = h("button", { class: "link-btn", style: `color:${green}d9` });
  idleAction.addEventListener("click", () => void Bridge.spotifyOpen());
  const idleSearchBtn = h("button", {
    type: "button",
    class: "link-btn np-idle-search",
    style: `color:${green}d9`,
    onclick: () => setSearch(true),
  }, t("Search"));
  const idleSub = h("span");
  const idleEl = h("div", { class: "int-card" },
    h("div", { class: "int-head" }, createServiceMochi("spotify", 20), h("b", { text: "Spotify" }), idleSub),
    h("div", { class: "int-status" }, idleDot, idleText),
    h("div", { class: "int-actions" }, idleAction, idleSearchBtn),
  );

  // Search only when entered; track selection uses Spotify Connect in the background.
  const searchInput = h("input", {
    class: "np-search-input",
    type: "search",
    maxlength: 250,
    autocomplete: "off",
    spellcheck: "false",
    placeholder: tl("Search songs, albums or artists…"),
    "aria-label": tl("Search songs, albums or artists…"),
  }) as HTMLInputElement;
  searchInput.value = "";
  const searchCloseBtn = h("button", {
    type: "button",
    class: "np-icon np-search-close",
    title: tl("Close"),
    "aria-label": tl("Close"),
    onclick: () => setSearch(false),
  }, svg(ICONS.xmark, 10));
  const searchBrand = h("span", { class: "np-search-brand", role: "img", "aria-label": "Spotify" }, svg(spotifyMark, 21));
  const searchBar = h("div", { class: "np-search-bar" }, searchBrand, searchInput, searchCloseBtn);
  const searchTabs = h("div", { class: "np-search-tabs", role: "group", "aria-label": tl("Search categories") });
  const tabButtons = searchCategories.map((category) => h("button", {
    type: "button", class: "np-search-tab", "aria-pressed": String(category === "tracks"),
    text: category === "tracks" ? tl("Songs") : category === "albums" ? tl("Albums") : tl("Artists"),
    onclick: () => {
      if (category === searchCategory) return;
      searchCategory = category;
      searchScroll = 0;
      if (searchError?.operation === "playback") searchError = null;
      paintSearch();
    },
  }));
  searchTabs.append(...tabButtons);
  const catalogBack = h("button", {
    type: "button", class: "np-icon np-catalog-back", title: tl("Back"), "aria-label": tl("Back"), onclick: backToCatalog,
  }, svg(ICONS.chevronLeft, 11, { stroke: 2.2 }), tl("Back"));
  const catalogHeader = h("div", { class: "np-catalog-header" });
  const searchStatus = h("div", { class: "np-search-status", role: "status" });
  const searchSettings = h("button", {
    type: "button", class: "link-btn np-search-settings", text: tl("Connect Spotify account"), hidden: true,
    onclick: () => { setSearch(false); callbacks.openSettings?.(); },
  });
  const searchResultsEl = h("div", { class: "np-search-results" });
  const searchEl = h("div", { class: "np-search-view" }, searchBar, searchTabs, catalogHeader, searchStatus, searchSettings, searchResultsEl);

  const el = h("div", { class: "np-root" });
  let showing: "playing" | "idle" | "search" | null = null;
  let searchOpen = false;
  let searchState: "idle" | "loading" | "done" = "idle";
  let playingResult = false;
  let searchError: { code: string; operation: "search" | "playback" } | null = null;
  let searchSession = 0;
  let searchToken = 0;
  let searchDebounce: number | null = null;
  let searchQuery = "";
  let searchResults = emptyCatalog;
  let searchCategory: SearchCategory = "tracks";
  let searchScroll = 0;
  const catalogPages: CatalogPage[] = [];
  let renderedCatalog: SpotifySearchResults | CatalogPage | undefined;
  let renderedCategory: SearchCategory | undefined;
  let renderedDetail: SpotifyAlbumDetail | SpotifyArtistOverview | null = null;
  const resultButtons: HTMLButtonElement[] = [];
  let shownTrack: SpotifyTrack | null = null;
  let shownCover: string | null = null;
  let playIcon: boolean | null = null;
  let volIconLevel = -1;
  let timer: number | null = null;
  let mixerShown = false;
  let mixer: SpotifyVolume | null = null;
  let reading: Promise<SpotifyVolume | null> | null = null;
  let pending: SpotifyVolumeChange | null = null;
  let writing: SpotifyVolumeChange | null = null;
  let immediate = false;
  let volumeTimer: number | null = null;
  let lastWrite = -Infinity;
  let lastLinuxVolume = 50;

  function cardVisible() {
    return !State.paused &&
      State.mode === "expanded" && State.view === "overview" &&
      State.focusTask?.id === SPOTIFY_ID && !State.visibleOverviewPanel && !planCardOpen();
  }

  function volumeIsVisible() {
    return !document.hidden && !searchOpen && !!Spotify.state.track && cardVisible();
  }

  function cancelSearchDebounce() {
    if (searchDebounce == null) return;
    window.clearTimeout(searchDebounce);
    searchDebounce = null;
  }

  function setSearch(on: boolean) {
    if (searchOpen === on) return;
    searchOpen = on;
    const session = ++searchSession;
    cancelSearchDebounce();
    if (on) {
      callbacks.keyboard?.(true);
      callbacks.holdOpen?.(true);
      window.setTimeout(() => {
        if (session === searchSession) searchInput.focus?.();
      }, 40);
    } else {
      searchToken++;
      searchState = "idle";
      searchError = null;
      searchQuery = "";
      searchInput.value = "";
      searchResults = emptyCatalog;
      searchCategory = "tracks";
      searchScroll = 0;
      catalogPages.length = 0;
      paintSearch();
      callbacks.keyboard?.(false);
      callbacks.holdOpen?.(false);
    }
    sync();
  }

  function scheduleSearch() {
    const query = searchInput.value.trim();
    if (query === searchQuery) return;
    searchQuery = query;
    cancelSearchDebounce();
    const mine = ++searchToken;
    searchState = query ? "loading" : "idle";
    searchResults = emptyCatalog;
    searchScroll = 0;
    searchError = null;
    paintSearch();
    if (query) searchDebounce = window.setTimeout(() => void runSearch(query, mine), 320);
  }

  async function runSearch(query: string, mine: number) {
    searchDebounce = null;
    try {
      const results = await Bridge.spotifySearchTracks(query);
      if (mine !== searchToken || !searchOpen) return;
      searchState = "done";
      searchResults = results;
    } catch (error) {
      if (mine !== searchToken || !searchOpen) return;
      searchState = "done";
      searchError = { code: spotifyErrorCode(error), operation: "search" };
    }
    paintSearch();
  }

  function activePage() {
    return catalogPages.at(-1);
  }

  async function playResult(startPlayback: () => Promise<unknown>, closeOnSuccess = false) {
    if (playingResult) return;
    const session = searchSession;
    const query = searchToken;
    const category = searchCategory;
    const page = activePage();
    const stillHere = () => session === searchSession && query === searchToken && category === searchCategory && page === activePage();
    playingResult = true;
    searchError = null;
    paintSearch();
    try {
      await startPlayback();
      if (closeOnSuccess && stillHere()) setSearch(false);
    } catch (error) {
      if (stillHere()) {
        searchError = { code: spotifyErrorCode(error), operation: "playback" };
      }
    } finally {
      playingResult = false;
      if (searchOpen) paintSearch();
    }
  }

  async function openDetails(page: CatalogPage) {
    const previous = activePage();
    if (previous?.kind === page.kind && previous.item.id === page.item.id) return;
    if (previous) previous.scroll = searchResultsEl.scrollTop;
    else searchScroll = searchResultsEl.scrollTop;
    catalogPages.push(page);
    searchError = null;
    paintSearch();
    catalogBack.focus({ preventScroll: true });
    try {
      if (page.kind === "album") page.detail = await Bridge.spotifyGetAlbumTracks(page.item.id);
      else page.detail = await Bridge.spotifyGetArtistOverview(page.item.id);
    } catch (error) {
      page.error = spotifyErrorCode(error);
    }
    if (searchOpen && activePage() === page) paintSearch();
  }

  function openAlbum(album: SpotifyAlbum) {
    return openDetails({ kind: "album", item: album, detail: null, error: null, scroll: 0 });
  }

  function openArtist(artist: SpotifyArtistRef, images: SpotifyImage[] = []) {
    return openDetails({ kind: "artist", item: artist, images, detail: null, error: null, scroll: 0 });
  }

  function backToCatalog() {
    if (!catalogPages.pop()) {
      setSearch(false);
      return;
    }
    searchError = null;
    paintSearch();
    (activePage() ? catalogBack : searchInput).focus({ preventScroll: true });
  }

  function paintSearch() {
    const page = activePage();
    searchBar.style.display = page ? "none" : "";
    searchTabs.hidden = !!page || searchQuery === "";
    catalogHeader.hidden = !page;
    tabButtons.forEach((button, i) => button.setAttribute("aria-pressed", String(searchCategories[i] === searchCategory)));
    let status = "";
    const error = searchError ?? (page?.error ? { code: page.error, operation: page.kind } : null);
    if (error) {
      status = spotifyErrorLabel(error.code, error.operation);
    } else if (playingResult) {
      status = t("Starting Spotify playback…");
    } else if (page && !page.detail) {
      status = page.kind === "album" ? t("Loading album…") : t("Loading artist…");
    } else if (searchState === "loading") {
      status = t("Searching…");
    } else if (!page && searchState === "done" && !searchResults[searchCategory].length) {
      if (searchCategory === "albums") status = t("No albums found.");
      else if (searchCategory === "artists") status = t("No artists found.");
      else status = t("No songs found.");
    }
    if (searchStatus.textContent !== status) searchStatus.textContent = status;
    searchStatus.hidden = !status;
    searchSettings.hidden = !callbacks.openSettings || (error?.code !== "not_connected" && error?.code !== "auth_expired");
    if (renderedCatalog !== (page ?? searchResults) || renderedCategory !== searchCategory || renderedDetail !== (page?.detail ?? null)) {
      renderCatalog(page);
    }
    for (const button of resultButtons) button.setAttribute("aria-disabled", String(playingResult));
  }

  function catalogThumb(images: SpotifyImage[]) {
    const thumb = h("span", { class: "np-search-thumb" });
    const note = svg(ICONS.musicNote, 12);
    note.style.color = `${green}b3`;
    const size = (image: SpotifyImage) => Math.min(image.width ?? Infinity, image.height ?? Infinity);
    const image = images.filter((image) => image.url && size(image) >= 64)
      .sort((a, b) => size(a) - size(b))[0] ?? images.find((image) => image.url);
    if (image) {
      thumb.append(h("img", {
        src: image.url, alt: "", draggable: "false", loading: "lazy",
        onerror: () => thumb.replaceChildren(note),
      }));
    } else thumb.append(note);
    return thumb;
  }

  function catalogSource(kind: "track" | "album" | "artist", id: string, name: string, showMark = false) {
    if (!/^[a-z0-9]+$/i.test(id)) return null;
    const url = `https://open.spotify.com/${kind}/${id}`;
    return h("a", {
      class: "np-catalog-source", href: url,
      title: tl("Open {title} on Spotify", { title: name }),
      "aria-label": tl("Open {title} on Spotify", { title: name }),
      onclick: (event) => {
        event.preventDefault();
        void Bridge.openUrl(url);
      },
    }, showMark ? svg(spotifyMark, 20) : svg(ICONS.arrowUpRight, 12));
  }

  function catalogLink(name: string, open: () => void) {
    return h("button", { type: "button", class: "np-catalog-link", title: name, text: name, onclick: open });
  }

  function artistLinks(artists: SpotifyArtistRef[]) {
    return artists.map((artist) => catalogLink(artist.name, () => void openArtist(artist)));
  }

  function catalogRow(
    kind: "track" | "album" | "artist",
    item: { id: string; name: string },
    images: SpotifyImage[],
    action: () => void,
    links: HTMLElement[],
  ) {
    const playback = kind === "track";
    const row = h("button", {
      type: "button", class: "np-search-row", onclick: action,
      title: item.name, "aria-label": playback ? tl("Play {title} on Spotify", { title: item.name }) : item.name,
    },
      catalogThumb(images),
      h("span", { class: "np-search-meta" }, h("span", { class: "np-search-title", text: item.name })),
      playback ? svg(ICONS.play, 11) : svg(ICONS.chevronRight, 10, { stroke: 2.2 }),
    );
    if (playback) resultButtons.push(row);
    return h("div", { class: "np-catalog-item", "data-kind": kind }, row,
      h("div", { class: "np-catalog-links" }, ...links, catalogSource(kind, item.id, item.name)));
  }

  function trackRow(track: SpotifySearchTrack, action: () => void, includeAlbum = true) {
    const links = artistLinks(track.artists);
    if (includeAlbum && track.album?.id) links.push(catalogLink(track.album.name, () => void openAlbum(track.album)));
    return catalogRow("track", track, track.album?.images ?? [], action, links);
  }

  function albumRow(album: SpotifyAlbum) {
    return catalogRow("album", album, album.images, () => void openAlbum(album), artistLinks(album.artists));
  }

  function primaryAction(label: ReturnType<typeof tl>, playTracks: () => Promise<unknown>) {
    const button = h("button", {
      type: "button", class: "np-catalog-primary", title: label, "aria-label": label,
      onclick: () => void playResult(playTracks),
    }, svg(ICONS.play, 11), label);
    resultButtons.push(button);
    return button;
  }

  function catalogGroup(title: ReturnType<typeof tl>, content: HTMLElement[]) {
    return h("section", { class: "np-catalog-group" }, h("h3", { class: "np-catalog-section-title", text: title }), ...content);
  }

  function catalogEmpty(message: ReturnType<typeof tl>) {
    return h("p", { class: "np-catalog-empty", text: message });
  }

  function renderCatalog(page: CatalogPage | undefined) {
    renderedCatalog = page ?? searchResults;
    renderedCategory = searchCategory;
    renderedDetail = page?.detail ?? null;
    clear(searchResultsEl);
    resultButtons.length = 0;
    if (!page) {
      clear(catalogHeader);
      const rows = searchCategory === "albums" ? searchResults.albums.map(albumRow) : searchCategory === "artists" ?
        searchResults.artists.map((artist) => catalogRow("artist", artist, artist.images, () => void openArtist(artist, artist.images), [])) :
        searchResults.tracks.map((track) => trackRow(track, () => void playResult(
          () => Bridge.spotifyPlayTrack(track.uri, track.album_uri || track.album?.uri || undefined), true,
        )));
      searchResultsEl.append(...rows);
      searchResultsEl.scrollTop = searchScroll;
      return;
    }

    const album = page.kind === "album" ? page.detail?.album ?? page.item : null;
    const artist = page.kind === "artist" ? page.detail?.artist ?? page.item : null;
    const item = album ?? artist ?? page.item;
    const images = page.kind === "artist" ? page.detail?.artist.images ?? page.images : album?.images ?? [];
    const by = album?.artists.length ? h("div", { class: "np-catalog-links np-search-sub" }, ...artistLinks(album.artists)) : null;
    let action: HTMLButtonElement | null = null;
    if (page.kind === "album" && page.detail) {
      const { album, tracks } = page.detail;
      action = primaryAction(tl("Play album"), () => Bridge.spotifyPlayContext(album.uri));
      const rows = tracks.map((track) => trackRow(track, () => void playResult(() => Bridge.spotifyPlayTrack(track.uri, album.uri)), false));
      searchResultsEl.append(...(rows.length ? rows : [catalogEmpty(tl("No songs found."))]));
    } else if (page.kind === "artist" && page.detail) {
      const { artist, top_tracks, albums, top_tracks_unavailable } = page.detail;
      const uris = top_tracks.map((track) => track.uri);
      if (uris.length) action = primaryAction(tl("Play top tracks"), () => Bridge.spotifyPlayTracks(uris));
      else if (top_tracks_unavailable) action = primaryAction(tl("Play artist"), () => Bridge.spotifyPlayContext(artist.uri));
      const top = top_tracks.map((track, i) => trackRow(track, () => void playResult(
        () => Bridge.spotifyPlayTracks([...uris.slice(i), ...uris.slice(0, i)]),
      )));
      searchResultsEl.append(
        catalogGroup(tl("Top tracks"), top.length ? top : [catalogEmpty(top_tracks_unavailable
          ? tl("Top tracks are unavailable for this Spotify app.") : tl("No top tracks found."))]),
        catalogGroup(tl("Albums"), albums.length ? albums.map(albumRow) : [catalogEmpty(tl("No albums found."))]),
      );
    }
    const restoreBackFocus = document.activeElement === catalogBack;
    clear(catalogHeader);
    catalogHeader.append(catalogBack, catalogThumb(images),
      h("div", { class: "np-search-meta" }, h("span", { class: "np-search-title", text: item.name }), by));
    if (action) catalogHeader.append(action);
    const source = catalogSource(page.kind, item.id, item.name, true);
    if (source) catalogHeader.append(source);
    if (restoreBackFocus) catalogBack.focus({ preventScroll: true });
    searchResultsEl.scrollTop = page.scroll;
  }

  searchInput.addEventListener("input", (e) => {
    if (!(e as InputEvent).isComposing) scheduleSearch();
  });
  searchInput.addEventListener("keydown", (e) => {
    if (!e.isComposing && e.key === "Enter") {
      e.preventDefault();
      scheduleSearch();
    } else if (!e.isComposing && e.key === "Escape") {
      e.preventDefault();
      setSearch(false);
    }
    e.stopPropagation();
  });
  searchEl.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    backToCatalog();
  });

  function syncVisibility() {
    if (searchOpen && (!cardVisible() || document.hidden)) {
      setSearch(false);
      return;
    }
    syncTimer();
    if (volumeIsVisible()) return;
    mixerShown = false;
    if (volumeTimer != null) window.clearTimeout(volumeTimer);
    volumeTimer = null;
    // Finish the user's last slider move, without leaving a debounce timer behind.
    if (pending) {
      immediate = true;
      sendVolume();
    }
  }
  State.subscribe(syncVisibility);
  document.addEventListener("visibilitychange", () => {
    syncVisibility();
    if (el.isConnected && volumeIsVisible()) refreshVolume();
  });

  function refreshVolume() {
    if (State.os !== "windows" || !volumeIsVisible() || reading || writing || pending) return;
    const request = Bridge.spotifyVolume();
    reading = request;
    void request.then((value) => {
      if (reading !== request) return;
      reading = null;
      mixer = value;
      if (volumeIsVisible()) paintVolume();
    });
  }

  function currentVolume(): SpotifyVolume | null {
    const level = pending?.level ?? writing?.level;
    if (State.os === "windows") {
      if (!mixer) return null;
      const togglingMute = !!writing?.toggleMute !== !!pending?.toggleMute;
      return { ...mixer, level: level ?? mixer.level, muted: mixer.muted !== togglingMute };
    }
    const actual = level ?? Spotify.state.volume;
    return { level: actual, muted: actual === 0, system: false };
  }

  function setVolume(fraction: number) {
    const value = currentVolume();
    const level = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    if (!value || value.level === level) return;
    changeVolume({ level });
  }

  function toggleMute() {
    const value = currentVolume();
    if (!value) return;
    changeVolume(State.os === "windows" ? { toggleMute: true } : { level: value.muted ? lastLinuxVolume : 0 }, true);
  }

  function changeVolume(change: SpotifyVolumeChange, now = false) {
    if (!Spotify.state.running || !volumeIsVisible()) return;
    reading = null;
    const level = change.level ?? pending?.level;
    const toggleMute = !!change.toggleMute !== !!pending?.toggleMute;
    pending = level == null && !toggleMute ? null : { level, toggleMute };
    immediate = !!pending && (immediate || now);
    paintVolume();
    sendVolume();
  }

  function sendVolume() {
    if (writing || !pending) return;
    // Coalesce pointer moves and serialize writes so an older request cannot win.
    const wait = immediate ? 0 : 50 - (performance.now() - lastWrite);
    if (wait > 0) {
      volumeTimer ??= window.setTimeout(() => {
        volumeTimer = null;
        sendVolume();
      }, wait);
      return;
    }
    if (volumeTimer != null) window.clearTimeout(volumeTimer);
    volumeTimer = null;
    lastWrite = performance.now();
    const next = pending;
    writing = next;
    pending = null;
    immediate = false;
    void applyVolume(next).then(() => {
      writing = null;
      paintVolume();
      sendVolume();
    });
  }

  async function applyVolume(change: SpotifyVolumeChange) {
    if (State.os === "windows") {
      const actual = await Bridge.spotifyVolume(change);
      if (actual) mixer = actual;
    } else if (change.level != null && await Bridge.spotifyControl("volume", change.level)) {
      Spotify.state = { ...Spotify.state, volume: change.level };
    }
  }

  function paintVolume() {
    const value = currentVolume();
    const name = value?.system ? t("System volume") : t("Spotify volume");
    const level = value?.level ?? 0;
    const muted = value?.muted ?? false;
    const icon = volumeLevel(muted ? 0 : level);
    if (icon !== volIconLevel) {
      volIconLevel = icon;
      volIcon.replaceChildren(svg([ICONS.volume0, ICONS.volume1, ICONS.volume2, ICONS.volume3][icon], 10, { stroke: 2.2 }));
    }
    if (State.os !== "windows" && level > 0) lastLinuxVolume = level;
    volIcon.disabled = !value;
    volIcon.title = value?.system
      ? (muted ? t("Unmute system volume") : t("Mute system volume"))
      : (muted ? t("Unmute Spotify") : t("Mute Spotify"));
    volIcon.setAttribute("aria-label", volIcon.title);
    volIcon.setAttribute("aria-pressed", String(muted));
    volume.enabled = !!value;
    volume.el.tabIndex = value ? 0 : -1;
    volume.el.setAttribute("aria-label", name);
    volume.el.setAttribute("aria-disabled", String(!value));
    volume.el.setAttribute("aria-valuenow", String(level));
    volume.set(level / 100);
    volume.el.title = value ? `${name} · ${level}%` : t("Unavailable");
  }

  function paintProgress() {
    const s = Spotify.state;
    const d = s.track?.duration ?? 0;
    const pos = dragFraction != null ? dragFraction * d : spotifyPosition(s, Date.now());
    const f = dragFraction ?? (d > 0 ? Math.min(1, Math.max(0, pos / d)) : 0);
    progress.set(f);
    elapsed.textContent = formatTime(f * d);
    remaining.textContent = d > 0 ? `-${formatTime(Math.max(0, d - f * d))}` : "";
  }

  /** The position runs on its own clock, twice a second, only while it plays on screen. */
  function syncTimer() {
    const run = Spotify.state.playing && showing === "playing" && el.isConnected && volumeIsVisible();
    if (run && timer == null) {
      timer = window.setTimeout(() => {
        timer = null;
        if (!Spotify.state.playing || showing !== "playing" || !el.isConnected || !volumeIsVisible()) return;
        paintProgress();
        syncTimer();
      }, 500);
    } else if (!run && timer != null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function syncPlaying(track: SpotifyTrack) {
    const s = Spotify.state;
    playingMochi.classList.toggle("is-playing", s.playing);
    playingMark.title = s.playing ? t("Spotify is playing") : t("Spotify is paused");
    if (shownTrack !== track) {
      shownTrack = track;
      title.textContent = isAd(track) ? t("Advertisement") : track.title;
      const sub = [track.artist, track.album].filter((x) => x).join(" · ");
      subtitle.textContent = sub;
      subtitle.style.display = sub ? "" : "none";
    } else if (isAd(track)) {
      title.textContent = t("Advertisement");
    }
    art.title = track.album ? t("{0} — open Spotify", { 0: track.album }) : t("Open Spotify");
    const cover = currentArtwork(s);
    syncCover(cover);

    progress.enabled = !isAd(track) && track.duration > 0;
    paintProgress();

    shuffle.style.color = s.shuffle ? green : "#6B7079";
    shuffle.title = s.shuffle ? t("Shuffle on") : t("Shuffle off");
    repeat.style.color = s.repeat ? green : "#6B7079";
    repeat.title = s.repeat ? t("Repeat on") : t("Repeat off");
    prev.title = t("Previous");
    next.title = t("Next");
    if (playIcon !== s.playing) {
      playIcon = s.playing;
      clear(play);
      const icon = svg(s.playing ? ICONS.pause : ICONS.play, 9);
      if (!s.playing) icon.style.transform = "translateX(1px)";
      play.append(icon);
    }
    play.title = s.playing ? t("Pause") : t("Play");

    paintVolume();
  }

  function syncCover(cover: string | null) {
    if (cover === shownCover) return;
    shownCover = cover;
    art.classList.toggle("has-art", cover !== null);
    if (cover) artImg.src = cover;
    else artImg.removeAttribute("src");
    if (cover && State.os === "windows") el.style.setProperty("--np-cover", `url(${JSON.stringify(cover)})`);
    else el.style.removeProperty("--np-cover");
  }

  function syncIdle() {
    syncCover(null);
    const installed = Spotify.state.installed || Spotify.state.running;
    idleDot.style.background = installed ? "#22C55E" : "#F4505E";
    idleText.textContent = installed ? t("Not playing") : t("Spotify not installed");
    idleAction.textContent = installed ? t("Open Spotify") : t("Get Spotify");
    idleSearchBtn.textContent = t("Search");
    idleSub.textContent = t(pillDefinition(SPOTIFY_ID)?.subtitle ?? N_("Integration"));
  }

  function sync() {
    const track = Spotify.state.track;
    const want = searchOpen ? "search" : track ? "playing" : "idle";
    if (want !== showing) {
      showing = want;
      clear(el);
      el.append(want === "search" ? searchEl : want === "playing" ? playingEl : idleEl);
      shownTrack = null;
    }
    if (want === "search") {
      paintSearch();
    } else if (track) {
      syncPlaying(track);
      if (!mixerShown && volumeIsVisible()) {
        mixerShown = true;
        refreshVolume();
      }
    } else syncIdle();
    el.classList.toggle("np-covered", want !== "search" && shownCover !== null && State.os === "windows" && State.mode === "expanded");
    syncTimer();
  }

  return { el, sync };
}
