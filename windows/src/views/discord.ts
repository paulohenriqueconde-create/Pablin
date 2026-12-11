import {
  DISCORD_COLOR, DISCORD_ID, DISCORD_VOICE_LABELS, Discord, discordShortcut, discordStatusLabel,
  type DiscordNotice, type DiscordVoiceAction,
} from "../core/discord";
import { Bridge, onEvent } from "../core/bridge";
import { State } from "../core/state";
import { language, t, tl } from "../i18n/i18n";
import { dot, h, svg } from "./dom";
import { ICONS } from "./icons";
import { planCardOpen } from "./usage";

function noticeContext(title: string): { label: string; sender?: string } {
  // Windows exposes toast text. Use the channel when Discord includes it in the title.
  const match = /^(.+?)\s+\((#[^,()]+)(?:,\s*([^()]+))?\)\s*$/.exec(title);
  if (match) return { sender: match[1], label: match[3] ? match[2] + " · " + match[3] : match[2] };
  const channel = /^(.+?)\s+(?:in|em)\s+(#\S.*)$/i.exec(title);
  return channel ? { sender: channel[1], label: channel[2] } : { label: title };
}

function groupNotices(notices: DiscordNotice[]) {
  const groups: { key: string; name: string; items: DiscordNotice[] }[] = [];
  for (const notice of notices) {
    const ctx = noticeContext(notice.title);
    const key = ctx.label.trim().toLocaleLowerCase();
    const previous = groups.at(-1);
    if (previous?.key === key) previous.items.push(notice);
    else groups.push({ key, name: ctx.label, items: [notice] });
  }
  return groups;
}

export function buildDiscordCard(openSettings: () => void) {
  const el = h("div", { class: "int-card discord-card" });
  const back = h("button", { class: "int-back wa-back", title: tl("Back"), "aria-label": tl("Back"), onclick: close },
    svg(ICONS.chevronLeft, 10, { stroke: 2.4 }));
  const title = h("b", { class: "wa-name" });
  const count = h("span", { class: "int-ago" });
  const read = h("button", { class: "link-btn discord-mark-read", text: tl("Mark as read"), onclick: markRead });
  const head = h("div", { class: "wa-head discord-head" }, back, dot(DISCORD_COLOR), title, count, read);
  const history = h("div", { class: "wa-messages discord-notices" });
  const feedback = h("span", { class: "discord-feedback", role: "status" });
  const clearRead = h("button", { class: "link-btn discord-clear", text: tl("Clear"), title: tl("Clear read notifications"), onclick: dismissRead });
  const actions = Object.keys(DISCORD_VOICE_LABELS) as DiscordVoiceAction[];
  const buttons = new Map(actions.map(action => {
    const icon = { mute: ICONS.micLine, deafen: ICONS.headphonesLine, disconnect: ICONS.phoneDownLine }[action];
    const slash = action === "disconnect" ? null : svg(ICONS.slashLine, 15, { stroke: 1.7 });
    slash?.classList.add("discord-action-slash");
    const button = h("button", { type: "button", class: "icon-btn discord-action " + action, onclick: () => void voiceAction(action) },
      svg(icon, 15, { stroke: 1.65 }), slash);
    if (action !== "disconnect") {
      button.addEventListener("contextmenu", event => {
        event.preventDefault();
        event.stopPropagation();
        void refreshVoice();
      });
    }
    return [action, button] as const;
  }));
  const toolbar = h("div", { class: "discord-actions", role: "group", "aria-label": tl("Discord voice controls") },
    ...buttons.values(), feedback, clearRead);
  el.append(head, history, toolbar);

  let selection: string | null = null;
  let groups = groupNotices([]);
  let listScroll = 0;
  let actionPending = false;
  let voiceVisible = false;
  let clearing = false;
  let last: {
    locale: ReturnType<typeof language>;
    selection: string | null;
    monitor: boolean;
    status: typeof Discord.status;
    notices: typeof Discord.notices;
    unread: typeof Discord.unread;
    unreadCount: number;
  } | null = null;

  const selectedGroup = () => selection === null ? undefined : groups.find(({ items }) => items.some(n => n.id === selection));
  const visible = () => State.mode === "expanded" && State.view === "overview" &&
    State.focusTask?.id === DISCORD_ID && !State.visibleOverviewPanel && !planCardOpen();

  function close() {
    if (selection === null) return;
    selection = null;
    sync();
    history.scrollTop = listScroll;
  }

  function open(id: string) {
    if (selection === null) listScroll = history.scrollTop;
    selection = id;
    if (State.settings.discord.markReadOnOpen) markRead();
    else sync();
  }

  State.subscribe(() => {
    if (!visible()) {
      voiceVisible = false;
      close();
      feedback.textContent = "";
    } else if (!State.settings.discord.monitor) {
      close();
    }
  });
  window.addEventListener("focus", () => {
    if (visible()) void refreshVoice();
  });
  if (State.os === "windows") {
    void onEvent<{ muted: boolean; deafened: boolean } | null>("discord-voice-rpc", (state) => {
      if (state) {
        Discord.voice = { ...state, rpc: true };
        if (visible()) paintActions();
      } else {
        Discord.voice = { muted: null, deafened: null, rpc: false };
        if (visible()) void refreshVoice(false);
      }
    });
  }

  function markRead() {
    for (const notice of selectedGroup()?.items ?? Discord.notices) Discord.unread.delete(notice.id);
    State.notify();
    sync();
  }

  async function dismissRead() {
    if (clearing) return;
    const ids = Discord.notices.filter(({ id }) => !Discord.unread.has(id)).map(({ id }) => id);
    if (!ids.length) return;
    clearing = true;
    feedback.textContent = "";
    for (const id of ids) Discord.dismissed.add(id);
    for (const id of Discord.dismissed) {
      if (Discord.dismissed.size <= 500) break;
      Discord.dismissed.delete(id);
    }
    Discord.notices = Discord.notices.filter(({ id }) => !Discord.dismissed.has(id));
    State.notify();
    sync();
    await Bridge.discordClearNotifications(ids);
    clearing = false;
    paintActions();
  }

  async function voiceAction(action: DiscordVoiceAction) {
    if (actionPending) return;
    actionPending = true;
    feedback.textContent = "";
    paintActions();
    const result = await Bridge.discordVoiceAction(action);
    const state = result ?? await Bridge.discordVoiceState();
    actionPending = false;
    if (state) Discord.voice = state;
    if (!result && visible()) {
      const error = action === "disconnect" ? "Could not send the Discord shortcut" : "Could not fully apply the Discord audio change";
      feedback.textContent = t(error);
    } else if (result?.shortcutSent === false && visible()) {
      feedback.textContent = t("Could not send the Discord shortcut");
    } else if (result?.audioApplied === false && visible()) {
      feedback.textContent = t("Could not fully apply the Discord audio change");
    }
    paintActions();
  }

  async function refreshVoice(allowRpc = true) {
    if (actionPending) return;
    actionPending = true;
    paintActions();
    const state = await Bridge.discordVoiceState(allowRpc);
    actionPending = false;
    if (state) Discord.voice = state;
    paintActions();
  }

  function paintActions() {
    const { muted, deafened, rpc } = Discord.voice;
    for (const [action, button] of buttons) {
      const pressed = action === "mute" ? muted : action === "deafen" ? deafened : null;
      const shortcut = discordShortcut(State.settings.discord, action);
      let label: string = DISCORD_VOICE_LABELS[action];
      if (action === "mute" && pressed) label = "Unmute microphone";
      if (action === "deafen" && pressed) label = "Undeafen";
      if (action === "disconnect" && !shortcut) label = "Set a dedicated Discord shortcut to disconnect";
      button.title = t(label);
      if (shortcut && (!rpc || action === "disconnect")) button.title += " (" + shortcut + ")";
      if (action !== "disconnect") button.title += "\n" + t("Right-click to resync the icon");
      button.setAttribute("aria-label", t(DISCORD_VOICE_LABELS[action]));
      if (pressed === null) button.removeAttribute("aria-pressed");
      else button.setAttribute("aria-pressed", String(pressed));
      button.disabled = actionPending || (action === "disconnect" && !shortcut);
    }
    clearRead.disabled = clearing || !Discord.notices.some(({ id }) => !Discord.unread.has(id));
  }

  function sync() {
    if (!visible()) return;
    if (!voiceVisible) {
      voiceVisible = true;
      void refreshVoice();
    }
    paintActions();
    const monitor = State.settings.discord.monitor;
    const locale = language();
    const { status, notices, unread } = Discord;
    if (last?.locale === locale && last.selection === selection && last.monitor === monitor &&
        last.status === status && last.notices === notices && last.unread === unread && last.unreadCount === unread.size) return;
    if (last?.notices !== notices) groups = groupNotices(notices);
    const group = selectedGroup();
    if (!group) selection = null;
    const switched = last?.selection !== selection;
    last = { locale, selection, monitor, status, notices, unread, unreadCount: unread.size };

    const scrollTop = history.scrollTop;
    back.hidden = !group;
    title.textContent = group?.name ?? "Discord";
    count.textContent = unread.size > 0 ? t("{0} unread", { 0: unread.size }) : "";
    read.hidden = !(group?.items ?? notices).some(({ id }) => unread.has(id));
    if (!monitor || notices.length === 0) {
      const text = !monitor ? t("Discord notification monitoring is off.")
        : status?.access === "allowed" && status.running ? t("No new messages") : discordStatusLabel(status);
      const settings = !monitor || status?.access !== "allowed"
        ? h("div", { class: "int-actions" }, h("button", { class: "link-btn", text: tl("Settings…"), onclick: openSettings }))
        : null;
      history.replaceChildren(h("div", { class: "wa-empty", text }), ...(settings ? [settings] : []));
      return;
    }

    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
    history.replaceChildren(...(group ? [group] : groups).map(({ name, items }) => {
      const isUnread = items.some(({ id }) => unread.has(id));
      const latest = items[0];
      const header = group
        ? h("div", { class: "discord-group-head" })
        : h("button", { type: "button", class: "discord-group-head", title: name, onclick: () => open(latest.id) });
      header.append(dot(DISCORD_COLOR, 5), h("b", { class: "wa-name", text: name }),
        h("span", { class: "int-ago discord-group-time", text: time.format(latest.createdAt) }),
        h("span", { class: "discord-group-count", text: String(items.length) }));
      const lines = [...items].reverse().map(notice => {
        const sender = noticeContext(notice.title).sender;
        return h("div", { class: "wa-text discord-message" },
          sender ? h("b", { text: sender + " · " }) : null, notice.body || t("New notification"));
      });
      return h("div", { class: isUnread ? "discord-group unread" : "discord-group" }, header, ...lines);
    }));
    history.scrollTop = group && switched ? history.scrollHeight : scrollTop;
  }

  return { el, sync };
}
