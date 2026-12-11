import { N_, t } from "../i18n/i18n";

export const DISCORD_ID = "integration_discord";
export const DISCORD_COLOR = "#5865F2";

export const DISCORD_VOICE_LABELS = {
  mute: N_("Mute microphone"),
  deafen: N_("Deafen"),
  disconnect: N_("Disconnect from voice"),
} as const;
export type DiscordVoiceAction = keyof typeof DISCORD_VOICE_LABELS;
export interface DiscordVoiceShortcuts { disconnect: string }
export const DISCORD_FALLBACK_SHORTCUTS = { mute: "Ctrl+Alt+Shift+M", deafen: "Ctrl+Alt+Shift+D" } as const;

export function dedicatedDiscordShortcut(value: string): string {
  const tokens = value.split("+");
  const key = tokens.pop()?.toUpperCase() ?? "";
  const modifiers = ["Ctrl", "Alt", "Shift"].filter(part => tokens.includes(part));
  const localDefault = modifiers.join("+") === "Ctrl+Shift" && /^[DLM]$/.test(key);
  if (modifiers.length === 0 || tokens.length !== modifiers.length || localDefault ||
      !/^(?:[A-Z0-9]|F[1-9]|F1[0-2])$/.test(key) || (key === "F4" && tokens.includes("Alt"))) return "";
  return [...modifiers, key].join("+");
}

export function discordShortcut(preferences: DiscordPreferences, action: DiscordVoiceAction) {
  if (action !== "disconnect") return DISCORD_FALLBACK_SHORTCUTS[action];
  const shortcut = dedicatedDiscordShortcut(preferences.voiceShortcuts?.disconnect ?? "");
  return Object.values(DISCORD_FALLBACK_SHORTCUTS).some(reserved => reserved === shortcut) ? "" : shortcut;
}

export interface DiscordVoiceState {
  muted: boolean | null;
  deafened: boolean | null;
  rpc: boolean;
  audioApplied?: boolean;
  shortcutSent?: boolean;
}

export interface DiscordRpcStatus {
  configured: boolean;
  clientId: string | null;
}

export interface DiscordPreferences {
  monitor: boolean;
  sound: boolean;
  alerts: boolean;
  markReadOnOpen: boolean;
  voiceShortcuts?: DiscordVoiceShortcuts;
}

export interface DiscordStatus {
  running: boolean;
  access: "allowed" | "denied" | "unspecified" | "unavailable";
}

export interface DiscordNotice {
  id: string;
  title: string;
  body: string;
  createdAt: number;
}

export interface DiscordSnapshot {
  status: DiscordStatus;
  revision: string;
  notices: DiscordNotice[] | null;
}

export const Discord = {
  status: null as DiscordStatus | null,
  notices: [] as DiscordNotice[],
  unread: new Set<string>(),
  dismissed: new Set<string>(),
  voice: { muted: null, deafened: null, rpc: false } as DiscordVoiceState,
};

export function discordDesktopLabel(status: DiscordStatus | null): string {
  if (!status) return t("Checking…");
  return status.running ? t("Discord Desktop is running.") : t("Discord Desktop is closed.");
}

export function discordStatusLabel(status: DiscordStatus | null): string {
  if (!status) return t("Checking…");
  switch (status.access) {
    case "unavailable": return t("Windows notification access is unavailable.");
    case "denied": return t("Windows notification access was denied.");
    case "unspecified": return t("Allow Windows notification access to see Discord messages here.");
    case "allowed": return discordDesktopLabel(status);
  }
}
