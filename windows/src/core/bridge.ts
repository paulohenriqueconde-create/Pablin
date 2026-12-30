// Thin wrapper over the Tauri commands/events. Every call is a no-op when the
// page is opened in a plain browser, so the island can be iterated on with
// `npm run dev` alone.

import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Settings } from "./state";
import type { RecapHistory, RecapPrefs } from "../recap/summary";
import type {
  CompactMedia,
  SpotifyAlbumDetail,
  SpotifyArtistOverview,
  SpotifyAuthStatus,
  SpotifySearchResults,
  SpotifyState,
  SpotifyVolume,
  SpotifyVolumeChange,
} from "./spotify";
import type { YandexMusicState } from "./yandex-music";
import type { GoogleSession } from "./google-account";
import type { UpdateStatus } from "./update";
import type { WaIslandView, WaSettingsView, WaTestResult } from "./whatsapp";
import type { LauncherKind, LauncherPreferences, LauncherShortcut } from "./launcher";
import type { SystemControls, SystemVolume, WindowsSettingsUri } from "./system-controls";
import type { PulsoCredentialKind, PulsoDetail, PulsoDevice } from "./pulso";
import type { OpensCall, OpensCallAction, OpensCredentialKind, OpensPhoneMode, OpensSipConfig, OpensState } from "./opens";
import type { TaigaAccount, TaigaCard, TaigaDetail, TaigaList } from "./taiga";
import type { AgendaInput, AgendaItem } from "./agenda";
import type { VaultNote, VaultSyncSummary } from "./vault";
import type { PontoAccount, PontoReceipt, PontoStatus } from "./ponto";
import type { GameModeSnapshot } from "./gamemode";
import type { DiscordRpcStatus, DiscordSnapshot, DiscordStatus, DiscordVoiceAction, DiscordVoiceState } from "./discord";

export const IS_TAURI =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!IS_TAURI) return null;
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    console.error(`[coucou] ${cmd} failed`, err);
    return null;
  }
}

export interface BootInfo {
  settings: Settings;
  /** Logical screen rect of the monitor the island lives on. */
  screen: { x: number; y: number; width: number; height: number; scale: number };
  version: string;
  hookPath: string;
  /** False where the OS has no global cursor (Wayland): see Island.followPageCursor. */
  cursorPoll: boolean;
  /** GNOME's top panel height, logical px (0 elsewhere): see Island.setTopPanel. */
  topPanel?: number;
}

/** The phone link (src-tauri/src/phone_link): how it is, never its secrets. */
export interface PhoneLinkStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  host: string;
  name: string;
  clients: number;
  error: string | null;
  /** The relay connection ("Away from home Wi-Fi"). */
  relayState: PhoneRelayState;
}

export type PhoneRelayState = "off" | "connecting" | "waiting" | "linked" | "accessRefused" | "unreachable" | "roomTaken" | "tooMany";

/** The relay switch and address. The access key is write-only: only whether one is stored comes back. */
export interface PhoneRelayStatus {
  enabled: boolean;
  url: string;
  hasAccess: boolean;
  state: PhoneRelayState;
  /** The relay settings are shown: for testers (COUCOU_RELAY_SETTINGS=1), or when a relay is already on. */
  shown: boolean;
}

/** Session details for the phone: the switch (off by default). */
export interface PhoneDetailsStatus {
  enabled: boolean;
}

/** Starting a Claude Code session from the phone: the switch (off by default). */
export interface PhoneLaunchStatus {
  enabled: boolean;
}

/** Chat from the phone: the switch and the models the phone may use ("provider/model"). */
export interface PhoneChatStatus {
  enabled: boolean;
  models: string[];
}

/** What the settings window shows to pair a phone. Only the settings window may ask. */
export interface PhoneLinkPairing {
  link: string;
  qrSvg: string;
  host: string;
  port: number;
  name: string;
  /** The relay's host when this link also carries the relay fields. */
  relay: string | null;
}

/** One session as the phone sees it; Rust stamps `updatedAt`. */
export interface PhoneLinkSession {
  pillId: string;
  agent: string;
  state: string;
  statusText: string;
  stepIndex: number;
  stepCount: number;
  /** Details, for a phone that has the capability (the user's switch). */
  steps?: string[];
  finalLine?: string;
  /** A folder name, never a path. */
  project?: string;
  color?: string;
  /** The files this session changed, for a phone that has `diffs` (Rust cuts them to a name and a count). */
  files?: PhoneLinkFile[];
}

export interface PhoneLinkFile {
  id: number;
  /** A file name; Rust keeps only its last segment. */
  name: string;
  added: number;
  removed: number;
  tooLarge?: boolean;
  isNew?: boolean;
}

/** One file's diff for the phone that asked: lines as [kind, text], kind "+", "-", " " or "@" (a hunk's first line). */
export interface PhoneLinkDiff {
  pillId: string;
  fileId: number;
  name: string;
  added: number;
  removed: number;
  tooLarge: boolean;
  gone: boolean;
  lines: [string, string][];
}

/** One plan window for the phone: used percentage (as the island has it) and when it resets (epoch ms). */
export interface PhoneLinkWindow {
  usedPct: number;
  resetsAt: number;
}

export interface PhoneLinkPlan {
  fiveHour?: PhoneLinkWindow;
  sevenDay?: PhoneLinkWindow;
  resetCredits?: number;
  planType?: string;
  updatedAt: number;
}

export interface PhoneLinkUsage {
  claude: PhoneLinkPlan | null;
  codex: PhoneLinkPlan | null;
}

/**
 * Last week's recap as the phone gets it: counts, the week's Monday and the busiest agent's name (cap `recap`). The project is a folder name that
 * Rust sends only to a phone that also may see session details. A week with no session is not sent: all zero clears the phone's card.
 */
export interface PhoneLinkRecap {
  /** The Monday that starts the week, YYYY-MM-DD (local). */
  week: string;
  minutes: number;
  sessions: number;
  files: number;
  linesAdded: number;
  linesRemoved: number;
  commands: number;
  allowed: number;
  denied: number;
  topAgent?: string;
  topProject?: string;
}

/** What one service pill says, for a phone whose user allowed it (Rust cuts every text to size). */
export interface PhoneLinkService {
  id: string;
  title: string;
  headline: string;
  reason?: string;
  items: { label: string; detail: string }[];
}

export interface PhoneServicesStatus {
  /** The services allowed for the phone. */
  services: string[];
}

export interface PhoneUsageStatus {
  enabled: boolean;
}

export interface PhoneRecapStatus {
  enabled: boolean;
}

export interface PhoneDiffsStatus {
  enabled: boolean;
}

export interface PhoneLinkApproval {
  requestId: string;
  sessionId: string;
  pillId: string;
  tool: string;
  command: string;
}

/** The question Claude Code is waiting on, for a phone that may answer it (phone_link/hub.rs). */
export interface PhoneLinkQuestion {
  requestId: string;
  sessionId: string;
  pillId: string;
  questions: { question: string; options: { label: string; description: string }[]; multiSelect: boolean }[];
}

export interface PhoneAnswersStatus {
  enabled: boolean;
}

export const Bridge = {
  boot: () => call<BootInfo>("boot"),
  /** The system's languages as the webview sees them, for Rust's own texts (i18n.rs). */
  setSystemLanguages: (languages: string[]) => call<void>("set_system_languages", { languages }),

  saveSettings: (settings: Settings) => call<void>("save_settings", { settings }),

  /** Shrink the window down to the invisible wake strip (hidden) or back to full. */
  /** Folds the window to `width`×`height` (the closed island) or grows it back to the panel. */
  setCollapsed: (collapsed: boolean, width?: number, height?: number, taiga = false) =>
    call<void>("set_collapsed", { collapsed, width: width ?? null, height: height ?? null, taiga }),

  /**
   * Pushes the island shape in window coordinates. Rust flips click-through from
   * its own cursor poll, so the flag is never a frame behind a click.
   */
  setIslandRect: (x: number, y: number, width: number, height: number, pillRadius: number | null, roundAll: boolean) =>
    call<void>("set_island_rect", { x, y, width, height, pillRadius, roundAll }),

  /** Give the window keyboard focus (chat field) and take it away again. */
  focusWindow: (focused: boolean) => call<void>("focus_window", { focused }),
  /** A keyboard shortcut opened the island: it keeps the keyboard until it folds. */
  grabKeyboard: () => call<void>("grab_keyboard"),

  reposition: () => call<void>("reposition"),
  fitZoom: (dpr: number) => call<boolean>("fit_zoom", { dpr }),

  /** Displays the island can be pinned to: `key` is what `settings.screen` stores. */
  listMonitors: () => call<{ key: string; label: string }[]>("list_monitors"),

  openUrl: (url: string) => call<void>("open_url", { url }),
  /** Opens a GitLab link only when it belongs to the configured instance. */
  openGitLabUrl: (url: string) => call<void>("open_gitlab_url", { url }),
  /** Opens the configured Gitea instance without exposing its URL to the page. */
  openGitea: () => call<void>("open_gitea"),
  /** Opens a Gitea link only if it belongs to the configured instance. */
  openGiteaUrl: (url: string) => call<void>("open_gitea_url", { url }),

  /** Which of these sounds have a file of the user's own in the sounds folder. */
  customSounds: (names: readonly string[]) => call<string[]>("custom_sounds", { names }),
  /** The user's file for one sound, as raw bytes. */
  customSound: (name: string) => call<ArrayBuffer>("custom_sound", { name }),
  revealSoundsFolder: () => call<void>("reveal_sounds_folder"),
  /** Tells the island to read the sounds folder again ("sounds-changed"). */
  reloadSounds: () => call<void>("reload_sounds"),

  /** "Open terminal" → opens the folder in VS Code when `code` is on PATH. */
  openInVSCode: (path: string | null) => call<boolean>("open_in_vscode", { path }),

  /**
   * "Open terminal": the window the session runs in when Rust found it
   * (Windows; Linux on X11 and KDE Plasma), else the folder in VS Code.
   */
  openSession: (sessionId: string | null, path: string | null) =>
    call<boolean>("open_session", { sessionId, path }),

  /** The Claude desktop app, for the Claude Desktop pill (Windows only). */
  openClaudeDesktop: () => call<boolean>("open_claude_desktop"),

  /**
   * A new Claude Code session: the user's terminal in `folder`, running
   * Claude Code with the prompt (src-tauri/src/launch.rs). False when it couldn't.
   */
  launchSession: (folder: string, prompt: string) => call<boolean>("launch_session", { folder, prompt }),

  /** The system's folder picker, `start` open in it; null when cancelled. */
  pickFolder: (start: string | null) => call<string | null>("pick_folder", { start }),

  /**
   * A file dropped on a session: its window comes forward and the paths are
   * pasted into it. "pasted", "copied" (on the clipboard only) or "failed".
   */
  dropIntoSession: (sessionId: string, path: string | null, paths: string[]) =>
    call<"pasted" | "copied" | "failed">("drop_into_session", { sessionId, path, paths }),

  /** The diff card's ↗: an existing file, in VS Code; never launched by its type. */
  openFileInVSCode: (path: string) => call<boolean>("open_file_in_vscode", { path }),

  quit: () => call<void>("quit_app"),

  openSettingsWindow: (page: string | null = null) => call<void>("open_settings_window", { page }),
  launcherDefaults: () => callOrThrow<LauncherShortcut[]>("launcher_defaults"),
  launcherPick: (kind: LauncherKind) => call<string | null>("launcher_pick", { kind }),
  launcherSave: (launcher: LauncherPreferences) => callOrThrow<void>("launcher_save", { launcher }),
  launcherOpen: (id: string) => callOrThrow<void>("launcher_open", { id }),
  pulsoSearch: (query: string) => callOrThrow<PulsoDevice[]>("search_pulso_devices", { query }),
  pulsoDetail: (id: number) => callOrThrow<PulsoDetail>("get_pulso_device_detail", { id }),
  pulsoCredentialKind: () => callOrThrow<PulsoCredentialKind | null>("pulso_credential_kind"),
  pulsoSetCredential: (kind: PulsoCredentialKind, value: string, username?: string) =>
    callOrThrow<void>("pulso_set_credential", { kind, value, username }),
  pulsoClearCredential: () => callOrThrow<void>("pulso_clear_credential"),
  pulsoTest: () => callOrThrow<void>("pulso_test_connection"),
  opensCredentialKind: () => callOrThrow<OpensCredentialKind | null>("opens_credential_kind"),
  opensSipHasPassword: () => callOrThrow<boolean>("opens_sip_has_password"),
  opensSipSetPassword: (password: string) => callOrThrow<void>("opens_sip_set_password", { password }),
  opensSipConfig: () => callOrThrow<OpensSipConfig>("opens_sip_config"),
  opensSetCredential: (kind: OpensCredentialKind, value: string, email?: string) =>
    callOrThrow<void>("opens_set_credential", { kind, value, email }),
  opensClearCredential: () => callOrThrow<void>("opens_clear_credential"),
  opensTest: () => callOrThrow<void>("opens_test_connection"),
  opensGetState: () => callOrThrow<OpensState>("opens_get_state"),
  opensSetPause: (pauseName: string, alreadyPaused: boolean) =>
    callOrThrow<void>("opens_set_pause", { pauseName, alreadyPaused }),
  opensUnpause: () => callOrThrow<void>("opens_unpause"),
  opensDial: (to: string, fromOverride: string, phoneMode: OpensPhoneMode) =>
    callOrThrow<string | null>("opens_dial", { to, fromOverride, phoneMode }),
  opensCallState: () => call<OpensCall>("opens_call_state"),
  opensCallAction: (action: OpensCallAction, callId?: string) =>
    callOrThrow<void>("opens_call_action", { action, callId }),
  opensAllowNotifications: () => callOrThrow<void>("opens_allow_notifications"),
  pontoAccount: () => callOrThrow<PontoAccount | null>("ponto_account"),
  pontoLogin: (email: string, password: string) => callOrThrow<PontoAccount>("ponto_login", { email, password }),
  pontoDisconnect: () => callOrThrow<void>("ponto_disconnect"),
  pontoGetStatus: () => callOrThrow<PontoStatus>("ponto_get_status"),
  pontoRegister: (latitude: number, longitude: number, photoBase64?: string) =>
    callOrThrow<PontoReceipt>("ponto_register", { latitude, longitude, photoBase64 }),
  taigaAccount: () => callOrThrow<TaigaAccount | null>("taiga_account"),
  taigaLogin: (username: string, password: string) => callOrThrow<TaigaAccount>("taiga_login", { username, password }),
  taigaLogout: () => callOrThrow<void>("taiga_logout"),
  taigaList: () => callOrThrow<TaigaList>("taiga_list"),
  taigaDetail: ({ kind, id }: TaigaCard) => callOrThrow<TaigaDetail>("taiga_detail", { kind, id }),
  taigaClaim: ({ kind, id, version }: TaigaCard, accountId: number) =>
    callOrThrow<{ detail: TaigaDetail | null }>("taiga_claim", { kind, id, version, accountId }),
  taigaReply: ({ kind, id, version }: TaigaCard, accountId: number, text: string) =>
    callOrThrow<{ detail: TaigaDetail | null }>("taiga_reply", { kind, id, version, accountId, text }),
  agendaList: () => callOrThrow<AgendaItem[]>("agenda_list"),
  agendaSave: (input: AgendaInput) => callOrThrow<AgendaItem[]>("agenda_save", { input }),
  agendaComplete: (id: string) => callOrThrow<AgendaItem[]>("agenda_complete", { id }),
  agendaSnooze: (id: string, minutes: number) => callOrThrow<AgendaItem[]>("agenda_snooze", { id, minutes }),
  agendaDelete: (id: string) => callOrThrow<AgendaItem[]>("agenda_delete", { id }),
  vaultListNotes: () => callOrThrow<VaultNote[]>("vault_list_notes"),
  vaultReadNote: (filename: string) => callOrThrow<string>("vault_read_note", { filename }),
  vaultSaveNote: (filename: string, content: string) =>
    callOrThrow<VaultNote>("vault_save_note", { filename, content }),
  vaultDeleteNote: (filename: string) => callOrThrow<void>("vault_delete_note", { filename }),
  vaultSync: () => callOrThrow<VaultSyncSummary>("vault_sync"),
  gameModeState: () => call<GameModeSnapshot>("game_mode_state"),
  gameModeSetEnabled: (enabled: boolean) => callOrThrow<GameModeSnapshot>("game_mode_set_enabled", { enabled }),
  getSystemControls: () => call<SystemControls>("get_system_controls"),
  getScreenBrightness: () => call<number>("get_screen_brightness"),
  toggleBluetooth: () => call<boolean>("toggle_bluetooth"),
  toggleWifi: () => call<boolean>("toggle_wifi"),
  setSystemVolume: (change: Partial<SystemVolume>) => call<boolean>("set_system_volume", change),
  setScreenBrightness: (level: number) => call<boolean>("set_screen_brightness", { level }),
  openWindowsSettingsUri: (uri: WindowsSettingsUri) => call<boolean>("open_windows_settings_uri", { uri }),

  /** Writes to %LOCALAPPDATA%\Coucou\coucou.log, next to the Rust lines. */
  log: (message: string) => call<void>("log_line", { message }),

  // ── Claude Code hooks ─────────────────────────────────────────────────────
  hooksStatus: () => call<HookStatus>("hooks_status"),
  /** Pill ID → whether that agent's hooks reach Coucou (read-only, Mac #183). */
  agentHooksStatus: () => call<Record<string, boolean>>("agent_hooks_status"),
  /** Diff to show before anything is written. `install: false` previews removal. */
  hooksPreview: (install: boolean) => callOrThrow<HookPreview>("hooks_preview", { install }),
  /**
   * Writes ~/.claude/settings.json — only ever after an explicit click, and only
   * when the file still matches the preview the user looked at.
   */
  hooksApply: (install: boolean, fingerprint: string) =>
    callOrThrow<string>("hooks_apply", { install, fingerprint }),

  // ── Other agents (Gemini CLI, Codex, Cursor…) ─────────────────────────────
  agentHooksList: () => call<AgentHookStatus[]>("agent_hooks_list"),
  /** Diff to show before anything is written. `install: false` previews removal. */
  agentHooksPreview: (agent: string, install: boolean) =>
    callOrThrow<AgentHookPlan>("agent_hooks_preview", { agent, install }),
  /**
   * Writes the agent's config — only ever after an explicit click, and only when
   * it still matches the preview the user looked at. Returns the backups taken.
   */
  agentHooksApply: (agent: string, install: boolean, fingerprint: string) =>
    callOrThrow<string>("agent_hooks_apply", { agent, install, fingerprint }),
  /** Settings → Agents → Antigravity → Approve commands from the notch, and whether its hooks can wait. */
  agyApprovalsStatus: () => call<AgyApprovalsStatus>("agy_approvals_status"),
  /** Off by default; only from the switch in Settings. */
  agyApprovalsSetEnabled: (enabled: boolean) =>
    callOrThrow<AgyApprovalsStatus>("agy_approvals_set_enabled", { enabled }),
  // ── Plan usage: the status line relay, installed apart from the hooks ──────
  /** Diff of the status line change. `install: false` previews taking the relay out. */
  statusLinePreview: (install: boolean) => callOrThrow<HookPreview>("status_line_preview", { install }),
  /** Same rules as hooksApply: an explicit click, and only for the diff that was shown. */
  statusLineApply: (install: boolean, fingerprint: string) =>
    callOrThrow<string>("status_line_apply", { install, fingerprint }),
  /**
   * Asks the Codex CLI (`codex app-server`) for its plan limits, as Codex's
   * /status does. The raw `account/rateLimits/read` result, or null when Codex
   * is missing, not signed in or slow (15 s).
   */
  codexPlanUsage: () => call<unknown>("codex_plan_usage"),

  approvalDecision: (requestId: string, decision: "allow" | "deny") =>
    call<void>("approval_decision", { requestId, decision }),
  /** "The card is up" — until this lands the relay only waits a moment. */
  approvalAck: (requestId: string) => call<void>("approval_ack", { requestId }),
  /** Answers a question Claude Code asked: question text → chosen label. */
  approvalAnswer: (requestId: string, answers: Record<string, string | string[]>) =>
    call<void>("approval_answer", { requestId, answers }),

  /** "Nobody can act on this" — Claude Code asks in the terminal right away. */
  approvalDecline: (requestId: string) => call<void>("approval_decline", { requestId }),

  // ── Phone link (Coucou for Android) ───────────────────────────────────────
  phoneLinkStatus: () => call<PhoneLinkStatus>("phone_link_status"),
  /** Only ever from the switch in Settings. Throws with the reason if it cannot start. */
  phoneLinkSetEnabled: (enabled: boolean) => callOrThrow<PhoneLinkStatus>("phone_link_set_enabled", { enabled }),
  phoneLinkPairing: () => callOrThrow<PhoneLinkPairing>("phone_link_pairing"),
  /** A new code: the phone that had the old one is disconnected. */
  phoneLinkNewPairing: () => callOrThrow<PhoneLinkPairing>("phone_link_new_pairing"),
  phoneDetailsStatus: () => call<PhoneDetailsStatus>("phone_details_status"),
  /** Off by default; only from the switch in Settings. Phones are reconnected so they learn about it. */
  phoneDetailsSetEnabled: (enabled: boolean) => callOrThrow<PhoneDetailsStatus>("phone_details_set_enabled", { enabled }),
  phoneAnswersStatus: () => call<PhoneAnswersStatus>("phone_answers_status"),
  /** Off by default; only from the switch in Settings. Phones are reconnected so they learn about it. */
  phoneAnswersSetEnabled: (enabled: boolean) => callOrThrow<PhoneAnswersStatus>("phone_answers_set_enabled", { enabled }),
  phoneDiffsStatus: () => call<PhoneDiffsStatus>("phone_diffs_status"),
  /** Off by default; only from the switch in Settings. Phones are reconnected so they learn about it. */
  phoneDiffsSetEnabled: (enabled: boolean) => callOrThrow<PhoneDiffsStatus>("phone_diffs_set_enabled", { enabled }),
  /** The answer to a phone's request for a file's diff (the "phone-link-getdiff" event); `conn` says which phone. */
  phoneLinkSendDiff: (conn: number, diff: PhoneLinkDiff) => call<void>("phone_link_send_diff", { conn, diff }),
  phoneServicesStatus: () => call<PhoneServicesStatus>("phone_services_status"),
  /** None by default; only from the ticks in Settings. Phones are reconnected so they learn about it. */
  phoneServicesSet: (services: string[]) => callOrThrow<PhoneServicesStatus>("phone_services_set", { services }),
  phoneLinkPublishServices: (services: PhoneLinkService[]) => call<void>("phone_link_publish_services", { services }),
  phoneRelayStatus: () => call<PhoneRelayStatus>("phone_relay_status"),
  /** Off by default; needs a valid wss:// address and a stored access key. */
  phoneRelaySet: (enabled: boolean, url: string) => callOrThrow<PhoneRelayStatus>("phone_relay_set", { enabled, url }),
  /** Write-only: stored in the OS keystore, never sent back. An empty value clears it. */
  phoneRelaySetAccess: (access: string) => callOrThrow<PhoneRelayStatus>("phone_relay_set_access", { access }),
  phoneUsageStatus: () => call<PhoneUsageStatus>("phone_usage_status"),
  /** Off by default; only from the switch in Settings. Phones are reconnected so they learn about it. */
  phoneUsageSetEnabled: (enabled: boolean) => callOrThrow<PhoneUsageStatus>("phone_usage_set_enabled", { enabled }),
  phoneLinkPublishUsage: (usage: PhoneLinkUsage) => call<void>("phone_link_publish_usage", { usage }),
  phoneRecapStatus: () => call<PhoneRecapStatus>("phone_recap_status"),
  phoneRecapSetEnabled: (enabled: boolean) => callOrThrow<PhoneRecapStatus>("phone_recap_set_enabled", { enabled }),
  phoneLinkPublishRecap: (recap: PhoneLinkRecap | null) => call<void>("phone_link_publish_recap", { recap: recap ?? {} }),
  phoneLaunchStatus: () => call<PhoneLaunchStatus>("phone_launch_status"),
  /** "Let the phone start Claude Code sessions" (settings window only). */
  phoneLaunchSetEnabled: (enabled: boolean) => callOrThrow<PhoneLaunchStatus>("phone_launch_set_enabled", { enabled }),
  /** The island's projects, as paths: Rust tells a phone their folder names only, and keeps the paths. */
  phoneLinkPublishProjects: (projects: string[]) => call<void>("phone_link_publish_projects", { projects }),
  phoneChatStatus: () => call<PhoneChatStatus>("phone_chat_status"),
  /** Off by default; only from the switch in Settings. Phones are reconnected so they learn about it. */
  phoneChatSetEnabled: (enabled: boolean) => callOrThrow<PhoneChatStatus>("phone_chat_set_enabled", { enabled }),
  phoneChatSetModels: (models: string[]) => callOrThrow<PhoneChatStatus>("phone_chat_set_models", { models }),
  phoneLinkPublish: (sessions: PhoneLinkSession[], approval: PhoneLinkApproval | null) =>
    call<void>("phone_link_publish", { sessions, approval }),
  phoneLinkPublishQuestion: (question: PhoneLinkQuestion | null) => call<void>("phone_link_publish_question", { question }),
  /** What Mochi wears ("auto" or an outfit), for phones that asked for it. */
  phoneLinkPublishPrefs: (outfit: string) => call<void>("phone_link_publish_prefs", { outfit }),

  // ── Chat, files, secrets ──────────────────────────────────────────────────
  /** One chat turn. The API key and any file bytes never leave Rust. */
  chatSend: (query: string, context: ChatContext | null, mail = false) =>
    callOrThrow<{ text: string }>("chat_send", { query, context, mail }),
  chatReset: () => call<void>("chat_reset"),
  /**
   * The models a provider offers, for the picker in the chat view. Rust asks
   * the provider only when it has a key (or a server address).
   */
  chatModels: (provider: string) => callOrThrow<ModelInfo[]>("chat_models", { provider }),
  claudeApiModels: () => callOrThrow<ModelInfo[]>("claude_api_models"),
  /** Settings → Local models → Connect: does the server answer, and with which models? */
  /** The custom server's key, bound to the address it is entered for. */
  localSetKey: (url: string, key: string) => call<void>("local_set_key", { url, key }),

  localConnect: (provider: "ollama" | "lmstudio" | "custom", url: string) =>
    callOrThrow<LocalServer>("local_connect", { provider, url }),
  /** Copies a dropped file into the inbox. */
  ingestFile: (path: string) => callOrThrow<DroppedFile>("ingest_file", { path }),
  /** Only ever tells you whether a key exists — never its value. */
  secretPresent: (key: string) => call<boolean>("secret_present", { key }),
  /** The user's own skin files (<config>/skins/*.json), as text. */
  userSkins: () => call<string[]>("user_skins"),
  /** Opens the user's skins folder in the file manager. */
  openSkinsFolder: () => call<void>("open_skins_folder"),
  /** Whether Claude can answer: the API key, or else the user's own Claude Code. */
  claudeReady: () => call<boolean>("claude_ready"),
  /** Settings → Chat → Your AI subscriptions: each switch and whether its tool is installed. */
  subscriptionStatus: () => call<SubscriptionStatus[]>("subscription_status"),
  /** Moves a switch; returns the rows as they are now. */
  subscriptionSet: (provider: string, on: boolean) =>
    call<SubscriptionStatus[]>("subscription_set", { provider, on }),
  /** Whether a provider can answer with this key: Claude Code stands in for a missing Anthropic one. */
  keyReady: (key: string) =>
    key === "anthropic-api-key" ? call<boolean>("claude_ready") : call<boolean>("secret_present", { key }),
  secretSet: (key: string, value: string) => callOrThrow<void>("secret_set", { key, value }),
  secretClear: (key: string) => callOrThrow<void>("secret_clear", { key }),

  // ── Integrations ──────────────────────────────────────────────────────────
  refreshIntegration: (id: string) => call<void>("refresh_integration", { id }),
  /** The GitHub card is on screen: refetch that part if it is stale. */
  githubRefresh: (section: "pulse" | "activity") => call<void>("github_refresh", { section }),
  /** Opens the configured n8n instance in the browser. */
  openN8n: () => call<void>("open_n8n"),

  /** Tray → Pause. Stops the integration pollers, not just the island. */
  setPaused: (paused: boolean) => call<void>("set_paused", { paused }),

  // ── Global shortcuts ──────────────────────────────────────────────────────
  /** How each global shortcut went when Rust last registered them. */
  shortcutsStatus: () => call<ShortcutsReport>("shortcuts_status"),
  /** Lets go of every global shortcut while Settings records a new one. */
  shortcutsSuspend: (suspended: boolean) => call<void>("shortcuts_suspend", { suspended }),

  // ── Weekly recap ──────────────────────────────────────────────────────────
  /** Turns and decisions from `since` (Unix seconds) on, plus the recap prefs. */
  recapHistory: (since: number) => call<RecapHistory>("recap_history", { since: Math.floor(since) }),
  recapPrefs: () => call<RecapPrefs>("recap_prefs"),
  recapSetEnabled: (enabled: boolean) => call<void>("recap_set_enabled", { enabled }),
  recapSetHideProjects: (hide: boolean) => call<void>("recap_set_hide_projects", { hide }),
  /** `week` is the Monday (YYYY-MM-DD) the recap opened on its own for. */
  recapMarkShown: (week: string) => call<void>("recap_mark_shown", { week }),
  recapClear: () => call<void>("recap_clear"),
  /** Writes the PNG (a data URL) into Pictures or Downloads; returns its path. */
  recapSavePng: (data: string, week: string) => callOrThrow<string>("recap_save_png", { data, week }),
  /** Opens the folder of the image saved last. */
  recapRevealSaved: () => call<void>("recap_reveal_saved"),

  // ── Mochi on the desktop (src-tauri/src/desktop.rs) ───────────────────────
  desktopInfo: () => call<DesktopInfo>("desktop_mochi_info"),
  /** Dragged out of the island: (x, y) is the pointer in island-window coordinates. */
  desktopPickUp: (x: number, y: number) => call<boolean>("desktop_mochi_pick_up", { x, y }),
  /** Linux: the pointer moved during that drag (Windows carries him from Rust). */
  desktopCarry: (x: number, y: number) => call<void>("desktop_mochi_carry", { x, y }),
  desktopCarryEnd: (x: number, y: number) => call<void>("desktop_mochi_carry_end", { x, y }),
  /** A drag started on the desktop Mochi; resolves to his top-left corner. */
  desktopDragBegin: () => call<[number, number] | null>("desktop_mochi_drag_begin"),
  /** X11: top-left corner, physical pixels. */
  desktopDragMove: (x: number, y: number) => call<void>("desktop_mochi_drag_move", { x, y }),
  desktopDragEnd: (x: number, y: number) => call<void>("desktop_mochi_drag_end", { x, y }),
  /** From the island to his spot. False: no spot on any connected display.
   *  `anywhere`: the first-visit corner then, rather than staying home. */
  desktopFlyOut: (anywhere = false) => call<boolean>("desktop_mochi_fly_out", { anywhere }),
  /** To the island, then hidden. `forget`: he lives in the island again. */
  desktopFlyHome: (forget: boolean) => call<boolean>("desktop_mochi_fly_home", { forget }),
  /** Asleep, the cursor poll stops. */
  desktopSetAsleep: (asleep: boolean) => call<void>("desktop_mochi_set_asleep", { asleep }),

  // ── Spotify (src-tauri/src/spotify.rs) ────────────────────────────────────
  /** Reads the player again (the card came on screen) and reports it. */
  spotifyRefresh: (knownArtwork: string | null) => call<SpotifyState | null>("spotify_refresh", { knownArtwork }),
  compactMedia: () => call<CompactMedia>("compact_media"),
  compactMediaControl: (source: string, action: "previous" | "playPause" | "next") =>
    call<boolean>("compact_media_control", { source, action }),
  spotifyVolume: (change?: SpotifyVolumeChange) => call<SpotifyVolume>("spotify_audio_volume", {
    level: change?.level,
    toggleMute: change?.toggleMute,
  }),
  /** True when Spotify took it. `value`: seconds for seek, 0/1 for shuffle and repeat, 0…100 for volume. */
  spotifyControl: (action: SpotifyAction, value?: number) =>
    call<boolean>("spotify_control", { action, value: value ?? null }),
  /** Brings Spotify forward or starts it; without it, its download page. */
  spotifyOpen: () => call<boolean>("spotify_open"),
  spotifySearchTracks: (query: string) => callOrThrow<SpotifySearchResults>("spotify_search_tracks", { query }),
  spotifyGetAlbumTracks: (albumId: string) => callOrThrow<SpotifyAlbumDetail>("spotify_get_album_tracks", { albumId }),
  spotifyGetArtistOverview: (artistId: string) => callOrThrow<SpotifyArtistOverview>("spotify_get_artist_overview", { artistId }),
  spotifyPlayTrack: (trackUri: string, contextUri?: string) =>
    callOrThrow<void>("spotify_play_track", { trackUri, contextUri: contextUri ?? null }),
  spotifyPlayContext: (contextUri: string) => callOrThrow<void>("spotify_play_context", { contextUri }),
  spotifyPlayTracks: (uris: string[]) => callOrThrow<void>("spotify_play_tracks", { uris }),
  spotifyAuthStatus: () => call<SpotifyAuthStatus>("spotify_auth_status"),
  spotifyConnect: (clientId: string) => callOrThrow<void>("spotify_connect", { clientId }),
  spotifyDisconnect: () => callOrThrow<void>("spotify_disconnect"),

  googleSessionStatus: () => callOrThrow<GoogleSession>("google_session_status"),
  googleLogin: () => callOrThrow<GoogleSession>("google_login"),
  googleLogout: () => callOrThrow<void>("google_logout"),
  driveSyncConfigPush: () => callOrThrow<void>("drive_sync_config_push"),
  driveSyncConfigPull: () => callOrThrow<boolean>("drive_sync_config_pull", { confirmed: true }),

  // ── WhatsApp (src-tauri/src/whatsapp) ─────────────────────────────────────
  /** The island's copy, asked once at start (then the "whatsapp" event). Island only. */
  whatsappIsland: () => call<WaIslandView>("whatsapp_island"),
  /** A conversation opened in the card: its latest messages, the receipt if Settings says so. */
  whatsappOpen: (chat: string) => call<void>("whatsapp_open", { chat }),
  whatsappClose: (chat: string) => call<void>("whatsapp_close", { chat }),
  whatsappMedia: (chat: string, messageId: string) => call<ArrayBuffer>("whatsapp_media", { chat, messageId }),
  whatsappDownloadAudio: (chat: string, messageId: string) => callOrThrow<ArrayBuffer>("whatsapp_download_audio", { chat, messageId }),
  whatsappOpenMedia: (chat: string, messageId: string) => call<boolean>("whatsapp_open_media", { chat, messageId }),
  /** The card's ↗: WhatsApp Desktop at the open conversation, or WhatsApp Web without it. */
  whatsappOpenApp: () => call<boolean>("whatsapp_open_app"),
  discordStatus: () => call<DiscordStatus>("discord_status"),
  discordSnapshot: (knownRevision: string | null) =>
    call<DiscordSnapshot>("discord_snapshot", { knownRevision }),
  discordRequestAccess: () => call<DiscordStatus>("discord_request_access"),
  discordOpen: () => call<void>("discord_open"),
  discordNotificationSettings: () => call<void>("discord_notification_settings"),
  discordVoiceAction: (action: DiscordVoiceAction) => call<DiscordVoiceState>("discord_voice_action", { action }),
  discordVoiceState: (allowRpc = true) => call<DiscordVoiceState>("discord_voice_state", { allowRpc }),
  discordRpcStatus: () => call<DiscordRpcStatus>("discord_rpc_status"),
  discordRpcConnect: (clientId: string, clientSecret: string) =>
    callOrThrow<DiscordRpcStatus>("discord_rpc_connect", { clientId, clientSecret }),
  discordRpcDisconnect: () => callOrThrow<void>("discord_rpc_disconnect"),
  discordClearNotifications: (ids: string[]) => call<number>("discord_clear_notifications", { ids }),
  /** Enter or the send button only. True once the gateway took it. */
  whatsappSend: (chat: string, text: string, clientMessageId?: string) =>
    call<boolean>("whatsapp_send", { chat, text, clientMessageId }),
  /** A chat id, or (Settings) a phone number. */
  whatsappIgnore: (chat: string) => call<void>("whatsapp_ignore", { chat }),
  whatsappUnignore: (chat: string) => call<void>("whatsapp_unignore", { chat }),
  /** Settings only, from here down. */
  whatsappSettings: () => call<WaSettingsView>("whatsapp_settings"),
  whatsappSetOptions: (enabled: boolean, muteGroups: boolean, markReadOnOpen: boolean) =>
    callOrThrow<void>("whatsapp_set_options", { enabled, muteGroups, markReadOnOpen }),
  /** `credential`: null keeps the stored one, "" removes it. */
  whatsappSaveGateway: (g: {
    gateway: "gowa" | "openwa"; url: string; credential: string | null; port: number; autoStart: boolean; gowaPath: string;
  }) => callOrThrow<void>("whatsapp_save_gateway", g),
  whatsappTest: () => call<WaTestResult>("whatsapp_test"),
  /** "Install WhatsApp" / "Update": GOWA from its GitHub releases, on this click only. */
  whatsappInstall: () => call<void>("whatsapp_install"),
  // ── Yandex Music (src-tauri/src/yandex_music.rs) ──────────────────────────
  /** Reads the player again (the card came on screen) and reports it. */
  yandexMusicRefresh: () => call<YandexMusicState | null>("yandex_music_refresh"),
  /** True when Yandex Music took it. `value`: seconds for seek, 0…100 for volume. */
  yandexMusicControl: (action: YandexMusicAction, value?: number) =>
    call<boolean>("yandex_music_control", { action, value: value ?? null }),
  /** Brings Yandex Music forward or starts it; without it, its download page. */
  yandexMusicOpen: () => call<boolean>("yandex_music_open"),
  /** Whether there is a Yandex Music to launch (Settings). */
  yandexMusicInstalled: () => call<boolean>("yandex_music_installed"),

  // ── New versions (src-tauri/src/update.rs) ────────────────────────────────
  updateStatus: () => call<UpdateStatus>("update_status"),
  /** The island's question or Settings' toggle: may Coucou look at GitHub on its own? */
  updateSetConsent: (allowed: boolean) => call<void>("update_set_consent", { allowed }),
  /** "Check now": one look at GitHub, the toggle on or off. */
  updateCheck: () => call<UpdateStatus>("update_check"),
  /** The island opened the card Rust offered ("ask" or "announce"). */
  updateShown: (kind: "ask" | "announce") => call<void>("update_shown", { kind }),
  /** Settings → Install X: opens the island's update card. */
  updateShow: () => call<void>("update_show"),
  updateLater: () => call<void>("update_later"),
  /** Blue Mochi in the tray while a new version waits (tray.rs). */
  trayUpdateHint: (on: boolean) => call<void>("tray_update_hint", { on }),
  updateDismiss: () => call<void>("update_dismiss"),
  /** "Update now" (Windows): download, check the SHA-256, run the installer, quit. */
  updateInstall: () => call<void>("update_install"),
  /** The release's page on github.com. */
  updateOpenPage: () => call<void>("update_open_page"),
};

export type SpotifyAction = "playPause" | "next" | "previous" | "seek" | "shuffle" | "repeat" | "volume";

export type YandexMusicAction = "playPause" | "next" | "previous" | "seek" | "volume";

export type ShortcutStatus =
  | "active" | "off" | "inUse" | "duplicate" | "invalid"
  | "typesCharacter" | "unsupported" | "notPorted"
  /** Wayland: handed to the desktop's portal, no answer yet / left out by it. */
  | "pending" | "refused";

export interface ShortcutsReport {
  /** `trigger`: on Wayland, the keys the desktop says run it, in its words. */
  actions: { id: string; status: ShortcutStatus; typed?: string; trigger?: string }[];
  /** "wayland" or "no-display" when no key grab can be made. */
  blocked: string | null;
  /** `<executable> --shortcut`: append an action id for a desktop shortcut. */
  command: string;
  /** Wayland: the shortcuts went to the desktop's GlobalShortcuts portal. */
  portal?: "pending" | "active" | null;
}

/** How the desktop Mochi's window works here (platform::DesktopMode). */
export type DesktopMode = "poll" | "window" | "layer" | "off";

export interface DesktopInfo {
  mode: DesktopMode;
  /** He was on the desktop when the app last quit. */
  onDesktop: boolean;
}

/** An event for one window only (island ⇄ desktop Mochi). Never throws. */
export async function emitToWindow(label: string, event: string, payload?: unknown) {
  if (!IS_TAURI) return;
  try {
    await emitTo(label, event, payload);
  } catch (err) {
    console.error(`[coucou] emit ${event} failed`, err);
  }
}

export interface IntegrationUpdate {
  id: string;
  data: Record<string, unknown>;
  error: string | null;
  event: { success: boolean; label: string; detail: string | null } | null;
}

export type ChatContext =
  | { kind: "file"; name: string; path: string }
  | { kind: "window"; appName: string; title: string; url?: string };

export interface ModelInfo {
  id: string;
  label: string;
}

/** One row of Settings → Chat → Your AI subscriptions (cli_relay.rs `Status`). */
export interface SubscriptionStatus {
  provider: string;
  /** The terminal tool that answers, or would once installed. */
  tool: string;
  installed: boolean;
  on: boolean;
  /** What to type once in a terminal to sign in. */
  signIn: string;
  installUrl: string;
  subscriptionOnly: boolean;
}

export interface LocalServer {
  /** The address as it is stored. */
  url: string;
  models: string[];
  /** The address is this machine. */
  loopback: boolean;
}

export interface DroppedFile {
  name: string;
  path: string;
  size: number;
}

export interface HookStatus {
  installed: boolean;
  /** Coucou's status line relay (plan usage) is the status line in settings.json. */
  planRelayInstalled: boolean;
  settingsPath: string;
  hookPath: string;
  hookReady: boolean;
  relayError?: string | null;
}

/** One agent other than Claude Code, as agents.rs reports it. */
export interface AgyApprovalsStatus {
  enabled: boolean;
  /** Coucou's PreToolUse hook can wait for a click (120 s); older hooks (10 s) must be installed again. */
  hooksReady: boolean;
}

export interface AgentHookStatus {
  /** The `--agent` name; its pill is `agent_<id>`. */
  id: string;
  name: string;
  installed: boolean;
  /** The file (or files, one per line) Coucou writes. */
  path: string;
  hookReady: boolean;
  /** The island can allow or deny this agent's permission requests. */
  approvals: boolean;
  /** What to do once it is written. */
  note: string;
}

export interface AgentHookPlan {
  diff: string;
  /** Where each existing file is copied first, one per line; "" when none. */
  backup: string;
  path: string;
  fingerprint: string;
}

export interface HookPreview {
  diff: string;
  backup: string;
  settingsPath: string;
  /** Hand back to hooksApply so only the reviewed diff is ever written. */
  fingerprint: string;
}

/** Same as `call`, but surfaces the error so the UI can show what went wrong. */
async function callOrThrow<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!IS_TAURI) throw new Error("not running inside Coucou");
  return invoke<T>(cmd, args);
}

export type BridgeEvent =
  | { name: "cursor"; payload: { x: number; y: number } }
  | { name: "tray"; payload: string }
  | { name: "hook"; payload: Record<string, unknown> }
  | { name: "screen-changed"; payload: null };

export interface DragDropPayload {
  type: "enter" | "over" | "drop" | "leave";
  paths?: string[];
  /** Where the pointer is, in physical pixels of the webview (Tauri's own drag events, Linux). */
  position?: { x: number; y: number };
}

interface WebView2Bridge {
  postMessageWithAdditionalObjects(message: unknown, objects: ArrayLike<unknown>): void;
}

/**
 * Files dragged onto the island. Only reaches us when the window takes the mouse.
 *
 * On Windows WebView2 takes the drop itself, as in Edge — Tauri's drop handling
 * never sees drags from the classic Explorer folder view (see
 * src-tauri/src/webview_drop.rs). Enter/over/leave come straight from the page;
 * the drop hands the File objects to Rust, which answers with their real paths
 * as a `file-drag` event. Elsewhere (Linux) Tauri's own drag events still do it.
 */
export async function onDragDrop(handler: (e: DragDropPayload) => void) {
  if (!IS_TAURI) return () => {};
  const webview = (window as unknown as { chrome?: { webview?: WebView2Bridge } }).chrome?.webview;
  if (!webview) {
    return getCurrentWebview().onDragDropEvent((event) => {
      handler(event.payload as DragDropPayload);
    });
  }
  const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
  // dragenter/dragleave fire for every element crossed; only the outermost pair counts.
  let depth = 0;

  const onEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (depth++ === 0) handler({ type: "enter" });
  };
  const onOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    // Without this WebView2 refuses the drop — or navigates to the file.
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    handler({ type: "over" });
  };
  const onLeave = (e: DragEvent) => {
    if (!hasFiles(e) || depth === 0) return;
    if (--depth === 0) handler({ type: "leave" });
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    depth = 0;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) {
      handler({ type: "drop", paths: [] });
      return;
    }
    webview.postMessageWithAdditionalObjects("coucou-file-drop", files);
  };

  window.addEventListener("dragenter", onEnter);
  window.addEventListener("dragover", onOver);
  window.addEventListener("dragleave", onLeave);
  window.addEventListener("drop", onDrop);
  const unlisten = await listen<DragDropPayload>("file-drag", (e) => handler(e.payload));
  return () => {
    window.removeEventListener("dragenter", onEnter);
    window.removeEventListener("dragover", onOver);
    window.removeEventListener("dragleave", onLeave);
    window.removeEventListener("drop", onDrop);
    unlisten();
  };
}

export async function onEvent<T>(name: string, handler: (payload: T) => void, signal?: AbortSignal) {
  if (!IS_TAURI || signal?.aborted) return () => {};
  const unlisten = await listen<T>(name, (e) => {
    if (!signal?.aborted) handler(e.payload);
  });
  const stop = () => {
    signal?.removeEventListener("abort", stop);
    unlisten();
  };
  if (signal?.aborted) {
    unlisten();
    return () => {};
  }
  signal?.addEventListener("abort", stop, { once: true });
  return stop;
}
