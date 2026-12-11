import { Bridge } from "../core/bridge";
import { State } from "../core/state";
import { FOCUS_SETTINGS_URI, type SystemControls, type SystemVolume } from "../core/system-controls";
import { t, tn } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

const REFRESH_MS = 3_000;

/** Coalesce rapidly changing slider values while a native write is in flight. */
function writer<T extends object>(save: (patch: T) => Promise<boolean | null>, onError: () => void) {
  let queued: T | null = null;
  let busy = false;
  let revision = 0;

  async function flush() {
    busy = true;
    try {
      while (queued) {
        const patch = queued;
        queued = null;
        if (!await save(patch) && !queued) onError();
      }
    } finally {
      busy = false;
    }
  }

  return {
    get busy() { return busy; },
    get revision() { return revision; },
    send(change: T) {
      revision++;
      queued = queued ? { ...queued, ...change } : change;
      if (!busy) void flush();
    },
  };
}

function tile(label: string, icon: string, action: (button: HTMLButtonElement) => void) {
  const name = h("b", { text: label });
  const detail = h("span");
  const button = h("button", { type: "button", class: "system-tile", onclick: () => action(button) },
    svg(icon, 16, { stroke: 1.8 }), h("span", { class: "system-tile-text" }, name, detail));
  return {
    button,
    paint(title: string, text: string, enabled: boolean | null = null) {
      name.textContent = title;
      detail.textContent = text;
      button.classList.toggle("on", enabled === true);
      button.title = text ? title + " · " + text : title;
      button.setAttribute("aria-label", button.title);
    },
  };
}

function slider(label: string, icon: HTMLElement | SVGSVGElement) {
  const input = h("input", {
    class: "system-range", type: "range", min: "0", max: "100", step: "1", value: "0",
    "aria-label": label, disabled: true,
  });
  const title = h("span", { class: "system-slider-name", text: label });
  const value = h("span", { class: "system-slider-value", text: "–" });
  const el = h("div", { class: "system-slider" }, icon, title, input, value);
  return {
    el, input,
    paint(name: string, level: number | null) {
      title.textContent = name;
      input.setAttribute("aria-label", name);
      input.disabled = level === null;
      if (level !== null) input.value = String(level);
      input.style.setProperty("--system-level", (level ?? 0) + "%");
      value.textContent = level === null ? "–" : level + "%";
    },
  };
}

export function buildSystemControls() {
  let active = false;
  let generation = 0;
  let fetching = false;
  let fetchingBrightness = false;
  let timer: number | null = null;
  let volumeState: SystemVolume | null = null;
  let brightnessLevel: number | null = null;
  const status = h("div", { class: "system-status", role: "status", hidden: true });
  const batteryText = h("span");
  const battery = h("span", { class: "system-battery", role: "img", hidden: true },
    svg(ICONS.battery, 15, { stroke: 1.7 }), batteryText);
  const heading = h("b", { text: t("Quick controls") });

  const wifi = tile(t("Wi-Fi"), ICONS.wifi, (button) => void act(button, Bridge.toggleWifi));
  const bluetooth = tile(t("Bluetooth"), ICONS.bluetooth, (button) => void act(button, Bridge.toggleBluetooth));
  const focus = tile(t("Focus"), ICONS.moon, (button) => {
    void act(button, () => Bridge.openWindowsSettingsUri(FOCUS_SETTINGS_URI));
  });
  const mute = h("button", { type: "button", class: "system-mute", disabled: true, onclick: toggleMute });
  const volume = slider(t("System volume"), mute);
  const light = slider(t("Brightness"), svg(ICONS.sun, 16, { stroke: 1.7 }));
  const el = h("div", { class: "system-controls" },
    h("div", { class: "int-head system-head" }, heading, battery),
    h("div", { class: "system-tiles" }, wifi.button, bluetooth.button, focus.button),
    volume.el, light.el, status,
  );
  const volumeWrites = writer<Partial<SystemVolume>>(Bridge.setSystemVolume, showError);
  const brightnessWrites = writer<{ level: number }>(
    ({ level }) => Bridge.setScreenBrightness(level), showError,
  );

  function showError() {
    if (!active) return;
    status.textContent = t("Windows could not apply this control.");
    status.hidden = false;
  }

  function onOff(enabled: boolean | null) {
    return enabled === null ? t("Unavailable") : enabled ? t("Turned on") : t("Off");
  }

  function paintVolume(value: SystemVolume | null) {
    volumeState = value;
    volume.paint(t("System volume"), value?.level ?? null);
    mute.disabled = value === null;
    mute.title = value?.muted ? t("Unmute system volume") : t("Mute system volume");
    mute.setAttribute("aria-label", mute.title);
    if (mute.getAttribute("aria-pressed") !== String(!!value?.muted)) {
      mute.setAttribute("aria-pressed", String(!!value?.muted));
      mute.replaceChildren(svg(value?.muted ? ICONS.speakerSlashLine : ICONS.speakerLine, 16, { stroke: 1.7 }));
    }
  }

  function toggleMute() {
    if (!active || !volumeState) return;
    const muted = !volumeState.muted;
    status.hidden = true;
    paintVolume({ ...volumeState, muted });
    volumeWrites.send({ muted });
  }

  volume.input.addEventListener("input", () => {
    if (!active || !volumeState) return;
    const level = volume.input.valueAsNumber;
    status.hidden = true;
    paintVolume({ ...volumeState, level });
    volumeWrites.send({ level });
  });
  light.input.addEventListener("input", () => {
    if (!active) return;
    const level = light.input.valueAsNumber;
    status.hidden = true;
    brightnessLevel = level;
    light.paint(t("Brightness"), level);
    brightnessWrites.send({ level });
  });

  async function act(button: HTMLButtonElement, action: () => Promise<boolean | null>) {
    if (!active || button.disabled) return;
    const revision = generation;
    button.disabled = true;
    status.hidden = true;
    try {
      const success = await action();
      if (!active || revision !== generation) return;
      if (success) void refresh();
      else showError();
    } finally {
      button.disabled = false;
    }
  }

  function paintStatus(state: SystemControls) {
    const wifiState = state.wifi;
    const wifiLabel = onOff(wifiState?.enabled ?? null);
    const wifiDetail = wifiState?.ssid ?? (wifiState?.connected ? t("Connected") : "");
    wifi.paint(t("Wi-Fi"), wifiDetail ? wifiLabel + " · " + wifiDetail : wifiLabel, wifiState?.enabled ?? null);
    const bt = state.bluetooth;
    const btLabel = onOff(bt?.enabled ?? null);
    const count = bt?.enabled && bt.connected !== null
      ? tn("{count} connected device", "{count} connected devices", bt.connected) : "";
    bluetooth.paint(t("Bluetooth"), count ? btLabel + " · " + count : btLabel, bt?.enabled ?? null);
    if (bt?.enabled == null) bluetooth.button.removeAttribute("aria-pressed");
    else bluetooth.button.setAttribute("aria-pressed", String(bt.enabled));
    battery.hidden = state.battery === null;
    if (state.battery) {
      batteryText.textContent = state.battery.level + "%";
      battery.title = t("Battery") + " · " + batteryText.textContent +
        (state.battery.pluggedIn ? " · " + t("Plugged in") : "");
      battery.setAttribute("aria-label", battery.title);
    }
  }

  function clearRefresh() {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }

  async function refreshBrightness() {
    if (!active || fetchingBrightness || brightnessWrites.busy || light.input.matches(":active")) return;
    fetchingBrightness = true;
    const revision = generation;
    const writeRevision = brightnessWrites.revision;
    try {
      const level = await Bridge.getScreenBrightness();
      if (active && revision === generation && writeRevision === brightnessWrites.revision &&
          !light.input.matches(":active")) {
        brightnessLevel = level;
        light.paint(t("Brightness"), level);
      }
    } finally {
      fetchingBrightness = false;
      if (active && revision !== generation) void refreshBrightness();
    }
  }

  async function refresh() {
    if (!active) return;
    void refreshBrightness();
    if (fetching) return;
    clearRefresh();
    fetching = true;
    const revision = generation;
    const started = performance.now();
    const volumeRevision = volumeWrites.busy ? null : volumeWrites.revision;
    try {
      const state = await Bridge.getSystemControls();
      if (!state || !active || revision !== generation) return;
      paintStatus(state);
      if (volumeRevision === volumeWrites.revision && !volumeWrites.busy && !volume.input.matches(":active")) {
        paintVolume(state.volume);
      }
    } finally {
      fetching = false;
      if (active) {
        if (revision !== generation) void refresh();
        else {
          const delay = REFRESH_MS - ((performance.now() - started) % REFRESH_MS);
          timer = window.setTimeout(() => void refresh(), delay);
        }
      }
    }
  }

  function syncVisibility() {
    const next = State.visibleOverviewPanel === "system" && !State.paused && !document.hidden;
    if (next === active) return;
    active = next;
    generation++;
    clearRefresh();
    if (active) {
      heading.textContent = t("Quick controls");
      focus.paint(t("Focus"), t("Open Windows settings"));
      light.paint(t("Brightness"), brightnessLevel);
      status.hidden = true;
      void refresh();
    }
  }

  // The card is mounted once with the other overview cards.
  wifi.paint(t("Wi-Fi"), "–");
  bluetooth.paint(t("Bluetooth"), "–");
  paintVolume(null);
  State.subscribe(syncVisibility);
  document.addEventListener("visibilitychange", syncVisibility);
  return { el };
}
