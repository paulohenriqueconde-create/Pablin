import { Bridge } from "../core/bridge";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

const speeds = [1, 1.5, 2] as const;
const speedLabels = ["1×", "1,5×", "2×"];

type Player = {
  chat: string | null;
  id: string;
  el: HTMLElement;
  toggle: HTMLButtonElement;
  progress: HTMLInputElement;
  time: HTMLElement;
  speed: HTMLButtonElement;
  note: HTMLElement;
  seconds: number | null;
  rate: number;
};

function elapsed(seconds: number) {
  const total = Math.floor(Math.max(0, seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function buildWhatsAppAudio(available: () => boolean) {
  const audio = h("audio", { preload: "none", hidden: true });
  const players = new Map<string, Player>();
  let chat: string | null = null;
  let ready: Promise<unknown> | null = null;
  let active: Player | null = null;
  let url: string | null = null;
  let loading = false;
  let revision = 0;

  function paintTime(player: Player, seconds = 0) {
    const live = active === player && url !== null;
    const current = live && Number.isFinite(seconds) ? seconds : 0;
    const length = live && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : player.seconds;
    player.progress.disabled = !live || !audio.seekable?.length || length === null || length <= 0;
    player.progress.max = String(length && length > 0 ? length : 1);
    player.progress.value = String(current);
    player.time.textContent = elapsed(current > 0 || length === null ? current : length);
  }

  function paintButton(player: Player) {
    const pending = player === active && loading;
    const playing = player === active && !pending && !!url && !audio.paused && !audio.ended;
    const label = pending ? "Carregando áudio…" : playing ? "Pausar áudio" : "Reproduzir áudio";
    if (player.toggle.title !== label) {
      player.toggle.title = label;
      player.toggle.setAttribute("aria-label", label);
      player.toggle.replaceChildren(pending ? h("span", { class: "wa-audio-loading" }) :
        svg(playing ? ICONS.pause : ICONS.play, 12, { fill: "currentColor" }));
    }
    player.toggle.disabled = pending || chat !== player.chat || !available();
    player.toggle.setAttribute("aria-busy", String(pending));
    player.speed.textContent = speedLabels[player.rate];
    player.speed.setAttribute("aria-label", `Velocidade ${speedLabels[player.rate]}`);
  }

  function stop() {
    if (!active) return;
    revision++;
    const previous = active;
    active = null;
    loading = false;
    if (url !== null) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      url = null;
    }
    paintButton(previous);
    paintTime(previous);
  }

  function fail(player: Player) {
    stop();
    player.note.textContent = "Não foi possível reproduzir o áudio. Tente novamente.";
  }

  async function toggle(player: Player) {
    if (!chat || chat !== player.chat || !ready || !available()) return;
    if (active === player && loading) return;
    if (active === player && url && !audio.paused && !audio.ended) {
      audio.pause();
      return;
    }
    const openedChat = chat;
    const opened = ready;
    player.note.textContent = "";
    if (active !== player) {
      stop();
      active = player;
    }
    const mine = ++revision;
    const current = () => active === player && mine === revision;
    loading = true;
    paintButton(player);
    try {
      if (!url) {
        await opened;
        if (!current()) return;
        const result = await Bridge.whatsappDownloadAudio(openedChat, player.id);
        if (!current()) return;
        const bytes = new Uint8Array(result);
        const mimeEnd = 1 + (bytes[0] ?? 0);
        const mime = new TextDecoder().decode(bytes.subarray(1, mimeEnd));
        if (mimeEnd >= bytes.length || !/^audio\/[a-z0-9.-]+$/.test(mime)) throw new Error("invalid audio");
        url = URL.createObjectURL(new Blob([bytes.subarray(mimeEnd)], { type: mime }));
        audio.src = url;
      }
      audio.playbackRate = speeds[player.rate];
      await audio.play();
    } catch {
      if (current()) fail(player);
    } finally {
      if (mine === revision) {
        loading = false;
        paintButton(player);
      }
    }
  }

  audio.addEventListener("timeupdate", () => { if (active) paintTime(active, audio.currentTime); });
  audio.addEventListener("loadedmetadata", () => { if (active) paintTime(active); });
  for (const event of ["play", "pause"]) {
    audio.addEventListener(event, () => { if (active) paintButton(active); });
  }
  audio.addEventListener("ended", stop);
  audio.addEventListener("error", () => {
    if (active && url && audio.error) fail(active);
  });

  return {
    el: audio,
    start(id: string, opened: Promise<unknown>) {
      chat = id;
      ready = opened;
    },
    reset() {
      chat = null;
      ready = null;
      players.clear();
    },
    stop,
    syncAvailability() {
      for (const player of players.values()) paintButton(player);
    },
    keep(ids: Set<string>) {
      for (const id of players.keys()) if (!ids.has(id)) players.delete(id);
    },
    player(id: string, seconds: number | null): HTMLElement {
      const existing = players.get(id) ?? (active?.chat === chat && active?.id === id ? active : null);
      if (existing) {
        players.set(id, existing);
        existing.seconds = seconds;
        paintButton(existing);
        paintTime(existing, audio.currentTime);
        return existing.el;
      }
      const button = h("button", { type: "button", class: "wa-audio-toggle" });
      const progress = h("input", { type: "range", min: "0", step: "any", "aria-label": "Posição do áudio" });
      const time = h("span", { class: "wa-audio-time" });
      const speed = h("button", { type: "button", class: "wa-audio-speed" });
      const note = h("div", { class: "wa-audio-note", role: "status" });
      const el = h("div", { class: "wa-audio-player" }, button, progress, time, speed, note);
      const player = { chat, id, el, toggle: button, progress, time, speed, note, seconds, rate: 0 };
      players.set(id, player);
      button.onclick = () => void toggle(player);
      progress.oninput = () => {
        if (player === active && !progress.disabled) audio.currentTime = Number(progress.value);
      };
      speed.onclick = () => {
        player.rate = (player.rate + 1) % speeds.length;
        if (player === active && url) audio.playbackRate = speeds[player.rate];
        paintButton(player);
      };
      paintButton(player);
      paintTime(player);
      return el;
    },
  };
}
