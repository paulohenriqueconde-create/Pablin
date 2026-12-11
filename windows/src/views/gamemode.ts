import { Bridge } from "../core/bridge";
import type { GameMetrics } from "../core/gamemode";
import { displayKeys, effective, SHORTCUTS } from "../core/shortcuts";
import { State } from "../core/state";
import { language, t } from "../i18n/i18n";
import { BotEngine, hexToRGB } from "../mochi/engine";
import { h } from "./dom";

const shortcut = SHORTCUTS.find(item => item.id === "toggleGameMode")!;

function reading(tag: "b" | "strong") {
  const value = document.createTextNode("");
  return {
    el: h(tag, {}, value),
    paint(text: string) {
      if (value.data !== text) value.data = text;
    },
  };
}

function metricValues(m: GameMetrics) {
  const integer = (value: number | null, unit = "") => value === null ? "—" : `${Math.round(value)}${unit}`;
  const usage = (value: number | null, temp: number | null) =>
    [integer(value, "%"), temp === null ? "" : integer(temp, " °C")].filter(Boolean).join(" · ");
  const ram = m.ramGb === null ? "—" : `${m.ramGb.toLocaleString(language(), { maximumFractionDigits: 1 })} GB`;
  return [integer(m.fps), usage(m.gpuPercent, m.gpuCelsius), usage(m.cpuPercent, m.cpuCelsius),
    m.ramPercent === null ? ram : `${ram} / ${integer(m.ramPercent, "%")}`];
}

export function buildGameHud() {
  const mochi = h("canvas", { class: "game-hud-mochi", "aria-hidden": "true", width: 64, height: 64 });
  const values = ["FPS", "GPU", "CPU", "RAM"].map(() => reading("b"));
  const chips = ["FPS", "GPU", "CPU", "RAM"].map((label, i) =>
    h("span", { class: "game-hud-metric" }, h("span", { text: label }), values[i].el));
  const preview = h("span", { class: "game-hud-preview", hidden: true });
  const el = h("div", { class: "game-hud", hidden: true, "aria-label": t("Game Mode") }, mochi, ...chips, preview);
  let painted = false;
  let last: GameMetrics | null = null;
  let locale = "";

  function syncMetrics() {
    const { metrics } = State.gameMode;
    const currentLocale = language();
    if (last === metrics && locale === currentLocale) return;
    last = metrics;
    locale = currentLocale;
    metricValues(metrics).forEach((value, index) => values[index].paint(value));
  }

  return {
    el,
    syncMetrics,
    sync(shown: boolean, notification: string) {
      if (el.hidden === shown) el.hidden = !shown;
      if (!shown) return;
      if (!painted) {
        painted = true;
        const ctx = mochi.getContext("2d");
        if (ctx) {
          const engine = new BotEngine();
          engine.isMini = true;
          engine.nervous = true;
          engine.bodyColor = hexToRGB("#ff642e");
          ctx.scale(2, 2);
          engine.draw(ctx, 32, 32);
        }
      }
      if (preview.textContent !== notification) {
        preview.textContent = notification;
        preview.hidden = !notification;
      }
      syncMetrics();
    },
  };
}

export function buildGameModeCard(setEnabled: (enabled: boolean) => Promise<void>) {
  let busy = false;
  const title = h("b", { text: t("Game Mode") });
  const status = h("span", { role: "status" });
  const trigger = h("button", { type: "button", class: "game-action" });
  const key = h("kbd");
  const config = h("button", {
    type: "button", class: "link-btn", text: t("Configure shortcut"),
    onclick: () => void Bridge.openSettingsWindow("shortcuts"),
  });
  const quiet = h("input", {
    type: "checkbox", onchange: () => {
      State.settings.gameModeQuiet = quiet.checked;
      State.notify();
      void Bridge.saveSettings(State.settings);
    },
  });
  const values = ["FPS", "GPU", "CPU", "RAM"].map(() => reading("strong"));
  const source = h("small", { class: "game-fps-source" });
  const meters = ["GPU", "CPU", "RAM"].map(label => h("meter", { min: 0, max: 100, hidden: true, "aria-label": label }));
  const metrics = h("div", { class: "game-metrics" },
    ...[t("Current FPS"), "GPU", "CPU", "RAM"].map((label, i) =>
      h("div", { class: "game-metric" }, h("span", { text: label }), values[i].el, i === 0 ? source : meters[i - 1]),
    ));
  const el = h("div", { class: "int-card game-card" },
    h("div", { class: "int-head" }, title, status),
    h("div", { class: "game-card-actions" }, trigger, key, config),
    h("label", { class: "game-quiet" }, quiet, h("span", { text: t("Mute WhatsApp and Discord sounds and banners") })),
    metrics,
  );

  let last: GameMetrics | null = null;
  let locale = "";

  function syncMetrics() {
    const { metrics } = State.gameMode;
    const currentLocale = language();
    if (last === metrics && locale === currentLocale) return;
    last = metrics;
    locale = currentLocale;
    metricValues(metrics).forEach((value, index) => values[index].paint(value));
    const percentages = [metrics.gpuPercent, metrics.cpuPercent, metrics.ramPercent];
    meters.forEach((meter, i) => {
      const percent = percentages[i];
      if (meter.hidden !== (percent === null)) meter.hidden = percent === null;
      if (percent !== null && meter.value !== percent) meter.value = percent;
    });
    const name = metrics.fpsSource === "rtss" ? "RTSS" : metrics.fpsSource === "dxgi" ? "DXGI / ETW" : "";
    if (source.textContent !== name) source.textContent = name;
  }

  function sync() {
    const { enabled } = State.gameMode;
    const binding = effective(shortcut, State.settings.shortcuts);
    const text = enabled ? t("Disable Game Mode") : t("Enable Game Mode");
    trigger.textContent = text;
    trigger.disabled = busy;
    trigger.setAttribute("aria-pressed", String(enabled));
    key.textContent = binding.enabled && binding.keys ? displayKeys(binding.keys) : t("Shortcut off");
    quiet.checked = State.settings.gameModeQuiet;
    syncMetrics();
  }

  trigger.addEventListener("click", async () => {
    busy = true;
    status.textContent = "";
    sync();
    try {
      await setEnabled(!State.gameMode.enabled);
    } catch {
      status.textContent = t("Could not start Game Mode.");
    } finally {
      busy = false;
      sync();
    }
  });
  return { el, sync, syncMetrics };
}
