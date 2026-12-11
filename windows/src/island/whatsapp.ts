// WhatsApp's reports → the page (src-tauri/src/whatsapp). The parts of WhatsAppController.swift that
// touch the island: a new message lights the pill and shows a brief preview while folded,
// Mochi smiles and the "pop" sound plays — once for a burst, not ten times — and the pill goes back
// to idle a minute later; the pill gets its small red dot while the gateway is down.

import { Bridge, onEvent } from "../core/bridge";
import { Sound } from "../core/sound";
import { State } from "../core/state";
import { MEDIA_LABELS, WHATSAPP_ID, WhatsApp, previewText, type WaIslandView, type WaMedia } from "../core/whatsapp";
import type { BotEmoteName } from "../core/layout";
import { t as translate } from "../i18n/i18n";

export interface WhatsAppHost {
  showNotificationPreview(source: typeof WHATSAPP_ID, sender: string, preview: string): void;
  dismissNotificationPreview(source: typeof WHATSAPP_ID): void;
  emote(name: BotEmoteName): void;
}

export type WaPillEvent =
  | { kind: "message"; chat: string; id: string; name: string; sender: string; text: string; media: WaMedia }
  | { kind: "read"; chat: string; ids: string[]; unread: number }
  | { kind: "reset" };

/** A burst of messages is one reaction. */
const ANNOUNCE_GAP_MS = 4_000;
const RESET_AFTER_MS = 60_000;

let lastAnnounce = -Infinity;
let resetTimer: number | null = null;
let announced: { chat: string; id: string } | null = null;

export function registerWhatsAppHandlers(island: WhatsAppHost) {
  void onEvent<WaIslandView>("whatsapp", applyWhatsApp);
  void onEvent<WaPillEvent>("whatsapp-pill", (e) => handlePillEvent(island, e));
  void Bridge.whatsappIsland().then((view) => {
    if (view) applyWhatsApp(view);
  });
}

function task() {
  return State.tasks.find((x) => x.id === WHATSAPP_ID);
}

/** A report from Rust: the card redraws, the pill's red dot follows the gateway. */
export function applyWhatsApp(view: WaIslandView) {
  const wasDown = WhatsApp.view.down;
  WhatsApp.view = view;
  const t = task();
  if (t && view.down !== wasDown) {
    if (view.down) t.pillBadge = "error";
    else if (t.pillBadge === "error") t.pillBadge = null;
  }
  State.notify();
}

export function handlePillEvent(island: WhatsAppHost, e: WaPillEvent, now = performance.now()) {
  if (e.kind === "reset") island.dismissNotificationPreview(WHATSAPP_ID);
  const t = task();
  if (!t) return;
  switch (e.kind) {
    case "message": {
      if (State.paused) return;
      announced = { chat: e.chat, id: e.id };
      t.state = "finished";
      t.steps = [e.name];
      t.stepIndex = 0;
      if (State.focusId !== WHATSAPP_ID) t.pillBadge = "finished";
      if (!State.muteGameNotifications && now - lastAnnounce > ANNOUNCE_GAP_MS) {
        lastAnnounce = now;
        island.emote("happy");
        Sound.play("pop");
      }
      if (!State.muteGameNotifications) {
        let preview = previewText(e);
        if (e.media?.kind === "image") preview = e.text?.trim() || `📷 ${translate(MEDIA_LABELS.image)}`;
        if (e.media?.kind === "sticker") preview = translate(MEDIA_LABELS.sticker);
        island.showNotificationPreview(WHATSAPP_ID, e.sender || e.name, preview);
      }
      if (resetTimer != null) window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        resetTimer = null;
        announced = null;
        const x = task();
        if (!x || x.state !== "finished") return;
        x.state = "idle";
        x.steps = [];
        x.stepIndex = 0;
        if (x.pillBadge === "finished") x.pillBadge = null;
        State.notify();
      }, RESET_AFTER_MS);
      break;
    }
    case "read":
      if (announced?.chat === e.chat && e.ids.includes(announced.id)) {
        island.dismissNotificationPreview(WHATSAPP_ID);
        if (resetTimer != null) window.clearTimeout(resetTimer);
        resetTimer = null;
        announced = null;
        t.state = "idle";
        t.steps = [];
        t.stepIndex = 0;
      }
      if (e.unread === 0 && t.pillBadge === "finished") t.pillBadge = null;
      break;
    case "reset":
      if (resetTimer != null) window.clearTimeout(resetTimer);
      resetTimer = null;
      announced = null;
      t.state = "idle";
      t.steps = [];
      t.stepIndex = 0;
      t.pillBadge = null;
      break;
  }
  State.notify();
}
