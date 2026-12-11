import { Bridge } from "../core/bridge";
import { PULSO_ORIGIN, pulsoError, type PulsoDetail, type PulsoDevice } from "../core/pulso";
import { State } from "../core/state";
import { language, t } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

function trackerName(device: PulsoDevice): string {
  return device.plate || device.serial || device.imei || t("Tracker");
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat(language(), { dateStyle: "short", timeStyle: "short" }).format(date);
}

export function buildPulsoCard(keyboard: (on: boolean) => void, openSettings: () => void) {
  const title = "Pulso (WebRota)";
  const query = h("input", {
    type: "search", maxlength: 80, autocomplete: "off", spellcheck: "false",
    class: "pulso-input",
  });
  const search = h("button", { type: "submit", class: "pulso-action" }, t("Search"));
  const status = h("div", { class: "pulso-status", role: "status" });
  const copyStatus = h("span", { class: "pulso-value", role: "status" });
  const body = h("div", { class: "pulso-body" });
  const form = h("form", { class: "pulso-search" }, query, search);
  const el = h("div", { class: "int-card pulso-card", "aria-label": title },
    h("div", { class: "int-head" }, h("b", { text: title }), copyStatus),
    form, status, body,
  );
  const visible = () => State.visibleOverviewPanel === "pulso" && !State.paused;
  let shown = false;
  let revision = 0;
  let busy = false;
  let matches: PulsoDevice[] = [];
  let hasKeyboard = false;

  function setBusy(next: boolean) {
    busy = next;
    search.disabled = next;
    body.setAttribute("aria-busy", String(next));
    status.textContent = next ? t("Searching Pulso…") : "";
    copyStatus.textContent = "";
  }

  function showError(error: unknown) {
    status.textContent = pulsoError(error);
    if (error === "sessionExpired" || error === "missingCredential") {
      status.append(" ", h("button", { class: "link-btn", type: "button", text: t("Settings…"), onclick: openSettings }));
    }
  }

  function field(label: string, value: string, copyable = false) {
    const caption = h("span", { class: "pulso-label", text: label });
    if (!copyable) return h("div", {}, caption, h("span", { class: "pulso-value", text: value, title: value }));
    const copy = h("button", {
      type: "button", class: "pulso-copy pulso-value", title: t("Copy {0}", { 0: label }),
      "aria-label": t("Copy {0}", { 0: label }),
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(value);
          if (visible() && copy.isConnected) copyStatus.textContent = t("Copied {0}.", { 0: label });
        } catch {
          if (visible() && copy.isConnected) copyStatus.textContent = t("Could not copy {0}.", { 0: label });
        }
      },
    }, h("span", { text: value }), svg(ICONS.copy, 11));
    return h("div", {}, caption, copy);
  }

  function renderDetail(detail: PulsoDetail) {
    const { device, last } = detail;
    const label = device.statusLabel || device.status || "—";
    const ignition = last?.ignition === 1 ? t("Ignition on") : last?.ignition === 0 ? t("Ignition off") : "—";
    const lat = last?.latitude;
    const lon = last?.longitude;
    const located = typeof lat === "number" && typeof lon === "number"
      && Number.isFinite(lat) && Number.isFinite(lon)
      && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
    const coordinates = located ? `${lat.toFixed(6)}, ${lon.toFixed(6)}` : "—";
    body.replaceChildren(
      h("div", { class: "pulso-device" },
        h("b", { class: "pulso-value", text: trackerName(device), title: trackerName(device) }),
        h("span", { class: "pulso-model pulso-value", text: device.model || "—", title: device.model || t("Model") }),
        h("span", { class: "pulso-badge", text: label, title: t("Status") }),
        h("span", { class: "pulso-badge", text: `${t("Ignition")} · ${ignition}` }),
      ),
      h("div", { class: "pulso-metrics" },
        field(t("Serial"), device.serial || "—", !!device.serial),
        field("IMEI", device.imei || "—", !!device.imei),
        field(t("Coordinates"), coordinates),
        field(t("Last signal"), formatTime(detail.lastSeen || last?.receivedAt)),
        field(t("GPS time"), formatTime(last?.dateTime)),
        field(t("Received at"), formatTime(last?.receivedAt)),
      ),
      h("div", { class: "pulso-links" },
        matches.length > 1 && h("button", {
          type: "button", class: "pulso-action", text: t("Back to results"), onclick: renderResults,
        }),
        located && h("button", {
          type: "button", class: "pulso-action", text: t("Open map"),
          onclick: () => void Bridge.openUrl(`https://www.google.com/maps?q=${lat},${lon}`),
        }),
        h("button", {
          type: "button", class: "pulso-action", text: t("Open Pulso"),
          onclick: () => void Bridge.openUrl(`${PULSO_ORIGIN}/rastreador/${device.id}`),
        }),
      ),
    );
    body.scrollTop = 0;
  }

  function renderResults() {
    status.textContent = "";
    copyStatus.textContent = "";
    body.replaceChildren(...matches.map((device) => {
      const name = trackerName(device);
      const summary = [device.model, device.statusLabel || device.status].filter(Boolean).join(" · ");
      return h("button", {
        class: "pulso-result", type: "button", title: name, onclick: () => void openDevice(device.id),
      }, h("b", { class: "pulso-value", text: name }), h("span", { class: "pulso-value", text: summary }));
    }));
    body.scrollTop = 0;
  }

  async function openDevice(id: number) {
    if (!visible() || busy) return;
    const request = ++revision;
    setBusy(true);
    try {
      const detail = await Bridge.pulsoDetail(id);
      if (request === revision && visible()) renderDetail(detail);
    } catch (error) {
      if (request === revision && visible()) {
        setBusy(false);
        showError(error);
      }
    } finally {
      if (request === revision && busy) setBusy(false);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!visible() || busy) return;
    const value = query.value.trim();
    if (value.length < 2) return showError("invalidQuery");
    const request = ++revision;
    matches = [];
    body.replaceChildren();
    setBusy(true);
    try {
      const results = await Bridge.pulsoSearch(value);
      if (request !== revision || !visible()) return;
      matches = results;
      setBusy(false);
      if (!results.length) status.textContent = t("No trackers found.");
      else if (results.length === 1) void openDevice(results[0].id);
      else renderResults();
    } catch (error) {
      if (request === revision && visible()) {
        setBusy(false);
        showError(error);
      }
    } finally {
      if (request === revision && busy) setBusy(false);
    }
  });

  function activateKeyboard() {
    if (hasKeyboard || !visible()) return;
    hasKeyboard = true;
    keyboard(true);
  }
  query.addEventListener("pointerdown", activateKeyboard);
  query.addEventListener("focus", activateKeyboard);
  State.subscribe(() => {
    if (!shown || visible()) return;
    shown = false;
    revision++;
    setBusy(false);
    matches = [];
    query.value = "";
    body.replaceChildren();
    if (hasKeyboard) keyboard(false);
    hasKeyboard = false;
  });

  return {
    el,
    sync() {
      if (shown || !visible()) return;
      shown = true;
      query.placeholder = t("Plate, serial or IMEI…");
      query.setAttribute("aria-label", query.placeholder);
      search.textContent = t("Search");
    },
  };
}
