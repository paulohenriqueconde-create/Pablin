import {
  DISCORD_FALLBACK_SHORTCUTS, DISCORD_VOICE_LABELS, dedicatedDiscordShortcut, discordShortcut,
  type DiscordPreferences, type DiscordRpcStatus, type DiscordVoiceShortcuts,
} from "../core/discord";
import { Bridge } from "../core/bridge";
import { recordPress } from "../core/shortcuts";
import { t, tl } from "../i18n/i18n";
import { h } from "../views/dom";

export function discordShortcutFields(preferences: () => DiscordPreferences, save: (shortcuts: DiscordVoiceShortcuts) => void) {
  const status = h("div", { class: "hint", role: "status" });
  const id = "discord-shortcut-disconnect";
  const input = h("input", { id, type: "text", readonly: true, class: "discord-shortcut-input", placeholder: tl("Press keys…") });
  const clear = h("button", { type: "button", text: tl("Clear"), onclick: () => saveShortcut("") });

  function saveShortcut(shortcut: string) {
    save({ disconnect: shortcut });
    clear.disabled = !shortcut;
    status.textContent = "";
    input.blur();
    input.value = shortcut;
  }

  input.addEventListener("focus", () => {
    status.textContent = "";
    input.value = "";
  });
  input.addEventListener("blur", () => { input.value = discordShortcut(preferences(), "disconnect"); });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      input.blur();
      return;
    }
    if (event.repeat) return;
    if (event.key === "Backspace" || event.key === "Delete") {
      saveShortcut("");
      return;
    }
    const press = recordPress(event, true);
    if (press.kind === "pending") return;
    const shortcut = press.kind === "keys" ? dedicatedDiscordShortcut(press.keys) : "";
    if (!shortcut || event.getModifierState("AltGraph")) {
      status.textContent = t("Use a dedicated combination with Ctrl, Alt, or Shift. Discord's built-in shortcuts are disabled here.");
      return;
    }
    if (Object.values(DISCORD_FALLBACK_SHORTCUTS).some(reserved => reserved === shortcut)) {
      status.textContent = t("That shortcut is already used for a Discord voice action.");
      return;
    }
    saveShortcut(shortcut);
  });
  const el = h("div", { class: "discord-shortcuts" },
    discordRpcSettings(),
    h("h3", { text: tl("Discord fallback shortcuts") }),
    h("div", { class: "hint", text: tl("For control without RPC, set Ctrl+Alt+Shift+M (Mute) and Ctrl+Alt+Shift+D (Deafen) in Discord Settings → Keybinds.") }),
    h("div", { class: "row" }, h("label", { for: id, text: tl(DISCORD_VOICE_LABELS.disconnect) }), input, clear),
    status);
  return {
    el,
    sync() {
      const shortcut = discordShortcut(preferences(), "disconnect");
      if (document.activeElement !== input) input.value = shortcut;
      clear.disabled = !shortcut;
    },
  };
}

function discordRpcSettings() {
  const clientId = h("input", { id: "discord-rpc-client-id", type: "text", inputmode: "numeric", autocomplete: "off", spellcheck: "false" });
  const secret = h("input", { id: "discord-rpc-client-secret", type: "password", autocomplete: "new-password" });
  const status = h("div", { class: "hint", role: "status" });
  const connect = h("button", { type: "button", text: tl("Authorize Discord RPC"), onclick: () => void update(true) });
  const disconnect = h("button", { type: "button", text: tl("Disconnect"), onclick: () => void update(false) });
  let current: DiscordRpcStatus | null = null;
  let busy = false;
  let request = 0;

  function paint() {
    connect.disabled = busy || !clientId.value.trim() || !secret.value.trim();
    disconnect.disabled = busy || current?.configured !== true;
    clientId.disabled = busy;
    secret.disabled = busy;
  }

  function errorLabel(error: unknown) {
    switch (String(error)) {
      case "invalid_credentials": return t("Check the Discord Client ID and Client Secret.");
      case "unavailable": return t("Open Discord Desktop and try authorizing RPC again.");
      case "authorization_denied": return t("Discord did not grant voice RPC access.");
      case "authorization_timeout": return t("Discord RPC authorization timed out. Try again.");
      case "not_approved": return t("Discord voice RPC requires an approved application.");
      case "storage_failed": return t("Could not update Discord RPC credentials in Windows.");
      default: return t("Could not update Discord RPC authorization.");
    }
  }

  async function update(authorize: boolean) {
    if (busy) return;
    request++;
    busy = true;
    const id = clientId.value.trim();
    const clientSecret = secret.value.trim();
    secret.value = "";
    status.textContent = authorize ? t("Waiting for authorization in Discord Desktop…") : "";
    paint();
    try {
      if (authorize) current = await Bridge.discordRpcConnect(id, clientSecret);
      else {
        await Bridge.discordRpcDisconnect();
        current = null;
        clientId.value = "";
      }
      status.textContent = authorize ? t("Discord RPC authorization saved.") : t("Discord RPC disconnected.");
    } catch (error) {
      status.textContent = errorLabel(error);
    } finally {
      busy = false;
      paint();
    }
  }

  clientId.addEventListener("input", paint);
  secret.addEventListener("input", paint);
  paint();
  const initialRequest = ++request;
  void Bridge.discordRpcStatus().then((loaded) => {
    if (initialRequest !== request) return;
    current = loaded;
    if (!clientId.value) clientId.value = loaded?.clientId ?? "";
    if (loaded?.configured) status.textContent = t("Discord RPC authorization saved.");
    paint();
  });

  return h("div", {},
    h("h3", { text: "Discord Local RPC" }),
    h("div", { class: "hint", text: tl("Optional. Discord voice RPC requires an approved application.") }),
    h("div", { class: "row" }, h("label", { for: clientId.id, text: "Discord Client ID" }), clientId),
    h("div", { class: "row" }, h("label", { for: secret.id, text: "Discord Client Secret" }), secret),
    h("div", { class: "row" }, connect, disconnect),
    status);
}
