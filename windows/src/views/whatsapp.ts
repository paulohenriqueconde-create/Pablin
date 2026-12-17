// The WhatsApp card — a DOM port of WhatsAppCardView, WhatsAppRow, WhatsAppConversationView,
// WhatsAppBubble and WhatsAppAvatar (WhatsAppViews.swift). Sizes, colours and wording are the Mac's.
//
// The list: one row per conversation (never one per message) with initials, name, age, the last
// message cut short and the unread count; when the gateway isn't linked, why, and a way to Settings.
// A click on a row opens the conversation: its last ten messages and a reply field. Enter sends,
// Shift+Enter starts a new line, Escape goes back to the list. Nothing is sent without the user's
// own Enter or click, and while a reply is being typed the island stays open.
//
// Built once and synced in place: the field keeps its draft and the keyboard while messages arrive.

import { h, svg, clear, dot } from "./dom";
import { ICONS } from "./icons";
import { Bridge } from "../core/bridge";
import { State } from "../core/state";
import {
  WHATSAPP_GREEN, WHATSAPP_ID, WhatsApp, canSend, initials, keyAction, lastMessages, linkColor, linkLabel,
  messageTime, preview, previewParts, sendErrorLabel, timeAgo, type WaConversation, type WaMessage, type WaSendError,
} from "../core/whatsapp";
import { language, t, tl } from "../i18n/i18n";
import { buildWhatsAppMedia } from "./whatsapp-media";
import { buildWhatsAppAudio } from "./whatsapp-audio";
import { createServiceMochi } from "../mochi/service-bots";

export interface WhatsAppCardHost {
  openSettings(): void;
  /** The island takes the keyboard for the reply field, and gives it back. */
  keyboard(on: boolean): void;
  /** The reply has focus or a draft: keep the island open. */
  holdOpen(on: boolean): void;
}

export interface WhatsAppCard {
  el: HTMLElement;
  sync(): void;
}

/** Initials on WhatsApp green: no photo is ever fetched (they live on WhatsApp's servers). */
function avatar(name: string, isGroup: boolean, size = 16): HTMLElement {
  const letters = initials(name);
  const el = h("span", { class: "wa-avatar", style: `width:${size}px;height:${size}px;font-size:${size * 0.42}px` });
  if (isGroup && letters === "#") el.append(svg(ICONS.stack, size * 0.6, { fill: WHATSAPP_GREEN }));
  else el.textContent = letters;
  return el;
}

function bubble(m: WaMessage, isGroup: boolean, attachment?: HTMLElement): HTMLElement {
  const { label, value } = previewParts(m);
  const box = h("div", { class: m.fromMe ? "wa-bubble mine" : "wa-bubble" });
  if (isGroup && !m.fromMe && m.senderName) box.append(h("div", { class: "wa-sender", text: m.senderName }));
  if (attachment) {
    box.classList.toggle("sticker", m.media?.kind === "sticker");
    box.append(attachment);
  } else if (label) box.append(h("div", { class: "wa-media", text: t(label) }));
  if (value) box.append(h("div", { class: "wa-text", text: value }));
  box.append(h("div", { class: "wa-time", text: messageTime(m.date) }));
  return h("div", { class: m.fromMe ? "wa-line mine" : "wa-line" }, box);
}

export function buildWhatsAppCard(host: WhatsAppCardHost): WhatsAppCard {
  // ── The list ──
  const unreadTag = h("span", { class: "wa-unread" });
  const head = h("div", { class: "int-head" }, createServiceMochi("whatsapp", 20), h("b", { text: "WhatsApp" }), unreadTag);
  const listBody = h("div", { class: "wa-list-body" });
  const listView = h("div", { class: "wa-list" }, head, listBody);

  // ── The conversation ──
  const back = h("button", { class: "int-back wa-back", title: tl("Back") }, svg(ICONS.chevronLeft, 10, { stroke: 2.4 }));
  const convoAvatar = h("span", {});
  const convoName = h("b", { class: "wa-name" });
  const convoHead = h("div", { class: "wa-head" }, back, createServiceMochi("whatsapp", 18), convoAvatar, convoName);
  const messages = h("div", { class: "wa-messages" });
  const media = buildWhatsAppMedia(messages, syncComposing);
  const audio = buildWhatsAppAudio(() => Boolean(openChat) && !State.paused && !document.hidden &&
    WhatsApp.view.on && !WhatsApp.view.down && WhatsApp.view.link.state === "connected");
  // The conversation is removed when navigating. Keep the media element in the island document.
  document.body.append(audio.el);
  const history = h("div", { class: "wa-history" }, messages, media.el);
  const field = h("textarea", { class: "wa-field", rows: "1", spellcheck: "true" }) as HTMLTextAreaElement;
  const sendBtn = h("button", { class: "wa-send", title: tl("Send") }, svg(ICONS.arrowUp, 12, { fill: "#0B0C0E" }));
  const reply = h("div", { class: "wa-reply" }, field, sendBtn);
  const note = h("div", { class: "wa-note" });
  const convoView = h("div", { class: "wa-convo" }, convoHead, history, reply, note);

  const el = h("div", { class: "int-card wa-card" }, listView, convoView);

  let openChat: string | null = null;
  let openGeneration: number | undefined;
  let audioGeneration = WhatsApp.view.generation;
  let lastConversation: WaConversation | undefined;
  const drafts = new Map<string, string>();
  const optimistic = new Map<string, { message: WaMessage; generation: number | undefined }>();
  const failedSends = new Map<string, WaSendError | null>();
  let nextMessageId = 0;
  let sending = false;
  let holding = false;
  /** The row whose "Ignore this chat" is showing (a right-click on it). */
  let ignoring: string | null = null;
  let listKey = "";
  let convoKey = "";

  const current = (): WaConversation | undefined =>
    openChat ? WhatsApp.view.conversations.find((c) => c.id === openChat) : undefined;

  function open(id: string) {
    openChat = id;
    openGeneration = WhatsApp.view.generation;
    lastConversation = current();
    ignoring = null;
    convoKey = "";
    const opened = Bridge.whatsappOpen(id);
    media.start(id, opened);
    audio.start(id, opened);
    host.keyboard(true);
    sync();
    field.focus({ preventScroll: true });
    window.setTimeout(() => {
      if (openChat === id && field.isConnected && document.activeElement === document.body) {
        field.focus({ preventScroll: true });
      }
    }, 120);
  }

  function close() {
    if (openChat == null) return;
    void Bridge.whatsappClose(openChat);
    openChat = null;
    openGeneration = undefined;
    lastConversation = undefined;
    field.value = "";
    media.reset();
    audio.reset();
    syncComposing();
    host.keyboard(false);
    listKey = "";
    sync();
  }

  async function send() {
    const chat = openChat;
    const text = field.value;
    if (!chat || !canSend(text, sending || WhatsApp.view.sending)) return;
    field.focus({ preventScroll: true });
    const date = Date.now();
    const id = `pending-${date}-${++nextMessageId}`;
    sending = true;
    failedSends.delete(chat);
    drafts.delete(chat);
    field.value = "";
    optimistic.set(id, {
      generation: WhatsApp.view.generation,
      message: {
        id, chat, sender: "", senderName: "", text: text.trim(), media: { kind: "none" },
        date, fromMe: true, mentionsMe: false,
      },
    });
    sync();
    messages.scrollTop = messages.scrollHeight;
    const sent = await Bridge.whatsappSend(chat, text, id);
    sending = false;
    if (!sent) {
      optimistic.delete(id);
      if (!drafts.has(chat)) drafts.set(chat, text);
      failedSends.set(chat, WhatsApp.view.sendError);
    }
    sync();
  }

  back.addEventListener("click", close);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && media.dismiss(true)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  sendBtn.addEventListener("click", () => void send());
  field.addEventListener("focus", syncComposing);
  field.addEventListener("blur", syncComposing);
  field.addEventListener("input", () => {
    if (openChat != null) drafts.set(openChat, field.value);
    syncComposing();
    syncSendButton();
  });
  field.addEventListener("keydown", (e) => {
    const action = keyAction(e);
    if (action === "send") {
      e.preventDefault();
      void send();
    } else if (action === "back") {
      // Back to the list, not the island folding away.
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  // Leaving the card (another pill, another view, the island folded) closes the conversation.
  State.subscribe(() => {
    if (State.paused || !WhatsApp.view.on || audioGeneration !== WhatsApp.view.generation ||
        WhatsApp.view.link.state === "needsQr" || WhatsApp.view.link.state === "unauthorized") audio.stop();
    audioGeneration = WhatsApp.view.generation;
    if (openChat == null) return;
    if (State.mode !== "expanded" || State.view !== "overview" || State.focusTask?.id !== WHATSAPP_ID ||
        State.visibleOverviewPanel || State.showingPlanDetail || !WhatsApp.view.on || openGeneration !== WhatsApp.view.generation) {
      close();
    } else audio.syncAvailability();
  });
  document.addEventListener?.("visibilitychange", audio.syncAvailability);
  window.addEventListener?.("pagehide", () => {
    audio.stop();
    close();
  });

  function syncComposing() {
    State.whatsappComposing = openChat != null && (field.value.length > 0 || document.activeElement === field);
    const next = State.whatsappComposing || media.viewing;
    if (holding !== next) {
      holding = next;
      host.holdOpen(next);
    }
  }

  function restoreDraft(chat: string) {
    const draft = drafts.get(chat) ?? "";
    // Assigning a value again moves the caret, even if only the history changed.
    if (field.value !== draft) field.value = draft;
    syncComposing();
  }

  function syncSendButton() {
    const ok = canSend(field.value, sending || WhatsApp.view.sending);
    sendBtn.classList.toggle("ready", ok);
    sendBtn.disabled = !ok;
  }

  function row(c: WaConversation): HTMLElement {
    const unread = c.unread > 0;
    const r = h("button", { class: unread ? "int-row wa-row unread" : "int-row wa-row" },
      avatar(c.name, c.isGroup),
      h("span", { class: "int-name wa-row-name", text: c.name }),
      h("span", { class: "int-ago", text: timeAgo(c.lastActivity) }),
    );
    const last = c.messages[c.messages.length - 1];
    if (ignoring === c.id) {
      r.append(h("span", { class: "wa-spacer" }), h("span", {
        class: "link-btn wa-ignore",
        text: t("Ignore this chat"),
        onclick: (e: Event) => {
          e.stopPropagation();
          ignoring = null;
          void Bridge.whatsappIgnore(c.id);
        },
      }));
    } else {
      if (last) r.append(h("span", { class: "int-sub wa-preview", text: preview(last, c.isGroup) }));
      r.append(h("span", { class: "wa-spacer" }));
      if (unread) r.append(h("span", { class: "wa-count", text: c.unread > 99 ? "99+" : String(c.unread) }));
    }
    r.addEventListener("click", () => open(c.id));
    r.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      ignoring = ignoring === c.id ? null : c.id;
      listKey = "";
      sync();
    });
    return r;
  }

  function syncList() {
    const v = WhatsApp.view;
    const key = [
      language(), v.link.state, "detail" in v.link ? v.link.detail : "", v.unread, ignoring,
      // The ages move on a minute at a time.
      Math.floor(Date.now() / 60_000),
      ...v.conversations.map((c) => `${c.id}|${c.name}|${c.unread}|${c.lastActivity}|${c.messages[c.messages.length - 1]?.id ?? ""}`),
    ].join("~");
    if (key === listKey) return;
    listKey = key;
    unreadTag.textContent = v.unread > 0 ? t("{0} unread", { 0: v.unread }) : "";
    unreadTag.style.display = v.unread > 0 ? "" : "none";
    const scrollTop = listBody.scrollTop;
    clear(listBody);
    if (v.link.state !== "connected") {
      listBody.append(
        h("div", { class: "int-status" }, dot(linkColor(v.link), 5), h("span", { class: "wa-status-text", text: linkLabel(v.link) })),
        h("div", { class: "int-actions" }, h("button", {
          class: "link-btn wa-settings", text: t("Settings…"), onclick: () => host.openSettings(),
        })),
      );
    } else if (v.conversations.length === 0) {
      listBody.append(h("div", { class: "wa-empty", text: t("No new messages") }));
    } else {
      listBody.append(h("div", { class: "int-rows wa-rows" }, ...v.conversations.map(row)));
    }
    listBody.scrollTop = scrollTop;
  }

  function syncConversation(c: WaConversation) {
    const v = WhatsApp.view;
    const pending = [...optimistic.values()].map(({ message }) => message).filter((message) => message.chat === c.id);
    const shown = lastMessages({ ...c, messages: [...c.messages, ...pending] });
    const key = JSON.stringify([language(), c.id, c.name, v.visualMedia, shown]);
    if (key !== convoKey) {
      const scrollTop = messages.scrollTop;
      const wasAtBottom = messages.scrollHeight - scrollTop - messages.clientHeight < 24;
      const first = convoKey === "";
      convoKey = key;
      clear(convoAvatar);
      convoAvatar.append(avatar(c.name, c.isGroup));
      convoName.textContent = c.name;
      convoName.title = c.id.split("@")[0];
      media.keep(v.visualMedia
        ? new Set(shown.filter((m) => m.media?.kind === "image" || m.media?.kind === "sticker").map((m) => m.id))
        : undefined);
      audio.keep(new Set(shown.filter((m) => m.media?.kind === "voice" || m.media?.kind === "audio").map((m) => m.id)));
      messages.replaceChildren(...shown.map((m) => {
        const item = m.media;
        const kind = item?.kind;
        const attachment = kind === "audio" || kind === "voice" ? audio.player(m.id, item.seconds)
          : v.visualMedia && (kind === "image" || kind === "sticker") ? media.thumbnail(m.id, kind) : undefined;
        return bubble(m, c.isGroup, attachment);
      }));
      // Follow new messages only while the reader is already at the bottom.
      messages.scrollTop = first || wasAtBottom ? messages.scrollHeight : scrollTop;
    }
    restoreDraft(c.id);
    field.placeholder = t("Reply…  (Shift+Enter: new line)");
    note.className = "wa-note";
    const sendError = failedSends.get(c.id);
    if (sendError !== undefined) {
      note.textContent = sendError ? sendErrorLabel(sendError) : t("Could not send the message");
      note.classList.add("err");
    } else if (v.link.state !== "connected") {
      note.textContent = linkLabel(v.link);
      note.classList.add("warn");
    } else {
      note.textContent = "";
    }
    syncSendButton();
  }

  function sync() {
    if (!WhatsApp.view.on) optimistic.clear();
    if (optimistic.size > 0) {
      for (const [id, pending] of optimistic) {
        if (pending.generation !== WhatsApp.view.generation || !WhatsApp.view.conversations.some((c) => c.id === pending.message.chat)) {
          optimistic.delete(id);
        }
      }
      for (const conversation of WhatsApp.view.conversations) {
        for (const message of conversation.messages) {
          if (message.clientMessageId) optimistic.delete(message.clientMessageId);
        }
      }
    }
    const latest = current();
    if (latest) lastConversation = latest;
    const c = latest ?? (State.whatsappComposing ? lastConversation : undefined);
    if (openChat != null && (!c || !WhatsApp.view.on)) {
      close();
      return;
    }
    listView.style.display = c ? "none" : "";
    convoView.style.display = c ? "" : "none";
    if (c) syncConversation(c);
    else syncList();
  }

  return { el, sync };
}
