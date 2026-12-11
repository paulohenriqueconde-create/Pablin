import { Bridge, onEvent } from "../core/bridge";
import { t, tl } from "../i18n/i18n";
import { h } from "../views/dom";

const LOOPBACK_CALLBACK = "http://127.0.0.1/callback";
const DASHBOARD_REDIRECT_URI = "http://127.0.0.1:8000/callback";
export function spotifySettings(signal: AbortSignal) {
  const clientId = h("input", {
    id: "spotify-client-id", type: "text", autocomplete: "off", autocapitalize: "off",
    spellcheck: "false", maxlength: 128,
  });
  const connect = h("button", { type: "submit", class: "primary", text: tl("Connect Spotify account") });
  const disconnect = h("button", { type: "button", text: tl("Disconnect"), onclick: () => void update(false) });
  const status = h("div", { class: "hint", role: "status" });
  const form = h("form", {},
    h("div", { class: "row" }, h("label", { for: clientId.id, text: "Spotify Client ID" }), clientId),
    h("div", { class: "hint" },
      t("Loopback callback"), " ", h("code", { text: LOOPBACK_CALLBACK }), ". ",
      t("Register {uri} in the Spotify Developer Dashboard. Coucou chooses a free port at sign-in.", { uri: DASHBOARD_REDIRECT_URI })),
    h("div", { class: "row" }, connect, disconnect),
    status);
  let current: Awaited<ReturnType<typeof Bridge.spotifyAuthStatus>> = null;
  let busy = false;
  let request = 0;

  function paint() {
    connect.disabled = busy || !!current?.pending || !clientId.value.trim();
    disconnect.disabled = busy || (!current?.connected && !current?.pending);
    clientId.disabled = busy || !!current?.pending;
  }

  function errorLabel(code: string) {
    switch (code) {
      case "invalid_client": return t("Check the Spotify Client ID and registered Redirect URI.");
      case "access_denied": return t("Spotify authorization was cancelled.");
      case "link_unavailable": return t("Could not open the local Spotify callback.");
      case "auth_expired": return t("Spotify authorization expired. Connect again.");
      case "auth_timeout": return t("Spotify authorization timed out. Try again.");
      case "auth_failed": return t("Spotify could not finish authorization. Check the Client ID and Redirect URI.");
      case "network": return t("Could not reach Spotify to finish authorization.");
      case "browser_failed": return t("Could not open the browser for Spotify authorization.");
      case "credential_store": return t("Could not update Spotify credentials in the system credential manager.");
      default: return t("Could not update the Spotify connection.");
    }
  }

  async function refresh() {
    const started = ++request;
    const next = await Bridge.spotifyAuthStatus();
    if (signal.aborted || started !== request) return;
    current = next;
    if (!clientId.value) clientId.value = next?.clientId ?? "";
    if (next?.error) status.textContent = errorLabel(next.error);
    else if (next?.pending) status.textContent = t("Waiting for Spotify authorization in your browser…");
    else status.textContent = next?.connected ? t("Spotify account connected.") : t("Not connected");
    paint();
  }

  async function update(authorize: boolean) {
    if (busy) return;
    busy = true;
    request++;
    paint();
    try {
      if (authorize) await Bridge.spotifyConnect(clientId.value.trim());
      else await Bridge.spotifyDisconnect();
      await refresh();
    } catch (error) {
      status.textContent = errorLabel(String(error));
    } finally {
      busy = false;
      paint();
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!connect.disabled) void update(true);
  });
  clientId.addEventListener("input", paint);
  void onEvent("spotify-auth", () => void refresh(), signal).catch(() => {});
  paint();
  void refresh();
  return form;
}
