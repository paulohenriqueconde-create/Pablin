// Spotify catalog search and playback from the island.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { calls, internals, sent } from "./tauri.mjs";
import { installFakeDom } from "./fakedom.mjs";
import { IDLE_SPOTIFY, SPOTIFY_ID, Spotify } from "../src/core/spotify.ts";
import { buildSpotifyCard } from "../src/views/spotify.ts";
import { DEFAULT_SETTINGS, State } from "../src/core/state.ts";
import { setLanguage } from "../src/i18n/i18n.ts";

installFakeDom();
document.addEventListener ??= () => {};

const track = (over = {}) => ({
  id: "spotify:track:abc",
  title: "Get Lucky",
  artist: "Daft Punk",
  album: "Random Access Memories",
  duration: 180,
  artUrl: "https://i.scdn.co/image/abc",
  ...over,
});

const playing = (over = {}) => ({
  ...IDLE_SPOTIFY,
  running: true,
  installed: true,
  track: track(),
  playing: true,
  position: 10,
  positionAt: 1_000,
  volume: 70,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  setLanguage("en");
  State.settings = { ...DEFAULT_SETTINGS, activeIntegrations: [SPOTIFY_ID] };
  State.os = "windows";
  State.tasks = [];
  State.focusId = null;
  State.mode = "expanded";
  State.view = "overview";
  State.paused = false;
  State.loadIntegrationTasks();
  State.setFocus(SPOTIFY_ID);
  Spotify.state = { ...IDLE_SPOTIFY };
  Spotify.artwork = null;
});

function enterQuery(card, query) {
  const input = card.el.querySelector(".np-search-input");
  assert.ok(input);
  input.value = query;
  for (const fn of input.listeners.get("input") ?? []) fn({ isComposing: false });
}

const rickAstley = {
  id: "0gxyHStUsqpMadRV0Di1Qt", uri: "spotify:artist:0gxyHStUsqpMadRV0Di1Qt", name: "Rick Astley",
};
const daftPunk = {
  id: "4tZwfgrHOc3mvqYlEYSvVi", uri: "spotify:artist:4tZwfgrHOc3mvqYlEYSvVi", name: "Daft Punk",
};

function catalogTrack(id, name, artist, albumId, albumName) {
  const album = {
    id: albumId,
    uri: `spotify:album:${albumId}`,
    name: albumName,
    artists: [artist],
    images: [],
    release_date: null,
  };
  return { id, uri: `spotify:track:${id}`, name, artists: [artist], album_uri: album.uri, album };
}

function searchResults(...tracks) {
  return { tracks, albums: [], artists: [] };
}

test("catalog search debounces input and starts playback in the background", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const match = catalogTrack(
    "4uLU6hMCjMI75M1A2tKUQC", "Never Gonna Give You Up", rickAstley,
    "6eUW0wxWtzkFdaEFsTJto6", "Whenever You Need Somebody",
  );
  const keyboard = [];
  const card = buildSpotifyCard({ keyboard: (on) => keyboard.push(on) });
  Spotify.state = playing();
  card.sync();

  const originalInvoke = internals.invoke;
  context.mock.method(internals, "invoke", async (cmd, args) => {
    await originalInvoke(cmd, args);
    if (cmd === "spotify_search_tracks") {
      return searchResults(match);
    }
    return null;
  });
  card.el.querySelector(".np-search-trigger").fire("click");
  assert.equal(sent("spotify_search_tracks").length, 0);
  enterQuery(card, "Never");
  enterQuery(card, "Never Gonna Give You Up");
  context.mock.timers.tick(319);
  assert.equal(sent("spotify_search_tracks").length, 0);
  context.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.deepEqual(sent("spotify_search_tracks"), [{ query: "Never Gonna Give You Up" }]);
  assert.ok(card.el.textContent.includes("Rick Astley"));

  card.el.querySelector(".np-search-row").fire("click");
  await new Promise(setImmediate);
  assert.deepEqual(sent("spotify_play_track"), [{ trackUri: match.uri, contextUri: match.album_uri }]);
  assert.equal(sent("spotify_open").length, 0);
  assert.equal(sent("spotify_open_track").length, 0);
  assert.equal(card.el.querySelector(".np-search-view"), null);
  assert.deepEqual(keyboard, [true, false]);
});

test("a disconnected account gets a Settings link after searching", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let settingsOpened = 0;
  const card = buildSpotifyCard({ openSettings: () => settingsOpened++ });
  Spotify.state = { ...IDLE_SPOTIFY, installed: true };
  card.sync();
  const originalInvoke = internals.invoke;
  context.mock.method(internals, "invoke", async (cmd, args) => {
    await originalInvoke(cmd, args);
    if (cmd === "spotify_search_tracks") throw "not_connected";
    return null;
  });

  assert.equal(card.el.find("BUTTON")[0].textContent, "Open Spotify");
  card.el.querySelector(".np-idle-search").fire("click");
  enterQuery(card, "Daft Punk & Pharrell");
  context.mock.timers.tick(320);
  await new Promise(setImmediate);

  assert.deepEqual(sent("spotify_search_tracks"), [{ query: "Daft Punk & Pharrell" }]);
  assert.match(card.el.querySelector(".np-search-status").textContent, /Connect your Spotify account in Settings/);
  assert.equal(card.el.querySelector(".np-search-row"), null);
  const connect = card.el.querySelector(".np-search-settings");
  assert.equal(connect.hidden, false);
  connect.fire("click");
  assert.equal(settingsOpened, 1);
  assert.equal(sent("spotify_open_search").length, 0);
});

test("a stale search cannot replace the latest results and a playback error keeps them visible", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const card = buildSpotifyCard();
  Spotify.state = { ...IDLE_SPOTIFY, installed: true };
  card.sync();
  const albumId = "2noRn2Aes5aoNVsU6iWThc";
  const match = catalogTrack("2Kh16tryMcpdUw4S1tA27R", "Harder, Better, Faster, Stronger", daftPunk, albumId, "Discovery");
  const stale = catalogTrack("69kOkLUCkxIZYexIgSG8rq", "One More Time", daftPunk, albumId, "Discovery");
  const { promise: firstSearch, resolve: resolveFirstSearch } = Promise.withResolvers();
  const originalInvoke = internals.invoke;
  context.mock.method(internals, "invoke", async (cmd, args) => {
    await originalInvoke(cmd, args);
    if (cmd === "spotify_search_tracks") {
      return args.query === "Daft Punk" ? firstSearch : searchResults(match);
    }
    if (cmd === "spotify_play_track") throw "no_active_device";
    return null;
  });

  card.el.querySelector(".np-idle-search").fire("click");
  enterQuery(card, "Daft Punk");
  context.mock.timers.tick(320);
  enterQuery(card, "Harder, Better");
  context.mock.timers.tick(320);
  await new Promise(setImmediate);
  resolveFirstSearch(searchResults(stale));
  await new Promise(setImmediate);

  assert.deepEqual(sent("spotify_search_tracks"), [{ query: "Daft Punk" }, { query: "Harder, Better" }]);
  const result = card.el.querySelector(".np-search-row");
  assert.match(result.textContent, /Harder, Better, Faster, Stronger/);
  assert.doesNotMatch(card.el.textContent, /One More Time/);
  result.fire("click");
  await new Promise(setImmediate);

  assert.deepEqual(sent("spotify_play_track"), [{ trackUri: match.uri, contextUri: match.album_uri }]);
  assert.match(card.el.querySelector(".np-search-status").textContent, /No Spotify Desktop device is available for playback/);
  assert.equal(card.el.querySelector(".np-search-row"), result);
  assert.equal(result.getAttribute("aria-disabled"), "false");
  card.el.querySelector(".np-search-close").fire("click");
});
