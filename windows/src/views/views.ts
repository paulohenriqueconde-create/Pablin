// Island views — DOM ports of IslandViewContent.swift. Paddings, font sizes,
// colours and wording are copied from the Swift views so both platforms read
// identically.

import { h, svg, clear, dot } from "./dom";
import { ICONS } from "./icons";
import { Ticker } from "./ticker";
import { State, type AgentTask, type OverviewPanel } from "../core/state";
import { buildTaigaPanel } from "./taiga";
import { buildAgenda } from "./agenda";
import { buildVaultPanel } from "./vault";
import { washRGBA, type IslandViewName, type Wash } from "../core/layout";
import { createMiniBot } from "../mochi/minibots";
import { createServiceMochi, SERVICE_MOCHI_COLORS } from "../mochi/service-bots";
import { buildPrompt } from "./chat";
import { buildChoose, buildUpload, buildUploading } from "./upload";
import { renderIntegrationCard, type IntegrationCardHooks } from "./integrations";
import { highlightRow, listRows, openRow } from "./github";
import { pillDefinition, sessionSubtitle } from "../core/pills";
import {
  PlanCard, buildPlanPill, claudePillVisible, closePlanCard, codexPillVisible, planCardOpen, refreshCodexPlanUsage,
} from "./usage";
import { buildDiffCard } from "./diff";
import { lastTextStep } from "../core/diff";
import { Bridge } from "../core/bridge";
import { buildRecap } from "./recap";
import { buildWardrobe } from "./wardrobe";
import { buildUpdate } from "./update";
import { buildWhatsNew } from "./whatsnew";
import { buildLaunch } from "./launch";
import { buildSpotifyCard, buildSystemMediaCard } from "./spotify";
import { SPOTIFY_ID, Spotify, type CompactMedia } from "../core/spotify";
import { buildWhatsAppCard } from "./whatsapp";
import { WHATSAPP_ID, WhatsApp } from "../core/whatsapp";
import { DISCORD_COLOR, DISCORD_ID, Discord } from "../core/discord";
import { buildDiscordCard } from "./discord";
import { buildLauncher } from "./launcher";
import { buildSystemControls } from "./system-controls";
import { buildPulsoCard } from "./pulso";
import { buildOpensCard } from "./opens";
import { buildPontoCard } from "./ponto";
import { buildGameModeCard } from "./gamemode";
import { MAIL_ID } from "../core/mail";
import { buildMailCard } from "./mail";
import { buildYandexMusicCard, buildYandexMusicPill, type YandexMusicPillHost } from "./yandex-music";
import { YANDEX_MUSIC_ID } from "../core/yandex-music";
import type { Outfit, OutfitSelection } from "../mochi/wardrobe";
import { language, t, tl, type Msg } from "../i18n/i18n";
import type { ViewCommand } from "../island/shortcuts";

export interface ViewActions {
  compactMedia(): CompactMedia | null;
  setView(v: IslandViewName): void;
  showOverviewPanel(panel: OverviewPanel): void;
  setGameModeEnabled(enabled: boolean): Promise<void>;
  /** "Cancel" on a dropped file: forgets it and goes back home. */
  cancelDrop(): void;
  collapse(): void;
  /** Folds a waiting card to the compact island without answering it. */
  foldApproval(): void;
  setFocus(id: string): void;
  openTerminal(): void;
  /** The ↗ button: opens whatever the focused pill points at. */
  openTarget(): void;
  openUrl(url: string): void;
  decide(d: "allow" | "deny"): void;
  /** Answers the question Claude Code asked: question text → chosen label. */
  answer(answers: Record<string, string | string[]>): void;
  /** Hands the pending request back to the terminal. */
  answerInTerminal(): void;
  toggleSound(): void;
  setVolume(v: number): void;
  setAutoClose(seconds: number): void;
  openSettingsWindow(): void;
  blip(): void;
  /** Wardrobe click: keeps the outfit ("auto" and "none" included). */
  chooseOutfit(selection: OutfitSelection): void;
  /** Wardrobe hover: shows an outfit on Mochi without keeping it; null ends it. */
  previewOutfit(outfit: Outfit | null): void;
  /** The island takes the keyboard (a text field in a card) or gives it back. */
  keyboard(on: boolean): void;
  /** Something is being typed in a card: the island stays open until it is sent or cleared. */
  holdOpen(on: boolean, source?: "launch" | "spotify" | "opens" | "ponto" | "whatsapp" | "taiga" | "agenda" | "vault"): void;
  /** A Claude Code session was started from the launch card: Mochi is pleased, the island folds. */
  launched(): void;
}

export interface ViewHost {
  el: HTMLElement;
  sync(): void;
  /** Updates the mounted Game Mode gauges without refreshing other cards. */
  syncGameMetrics?(): void;
  /** Called when the view becomes active, for views with a text field. */
  focus?(): void;
  /** Called every frame while the view is on screen. True = needs another frame. */
  tick?(nowMs: number): boolean | void;
  /** Ctrl+O / Ctrl+E while the view is on screen (island/shortcuts.ts). */
  command?(command: ViewCommand): void;
}

// ── Shared pieces ─────────────────────────────────────────────────────────────

function card(wash: Wash, ...children: (Node | string)[]): HTMLElement {
  const el = h("div", { class: wash ? "card wash" : "card" }, ...children);
  if (wash) el.style.setProperty("--wash", washRGBA(wash));
  return el;
}

function btn(
  label: string | Msg,
  kind: "primary" | "secondary",
  onClick: () => void,
  kbd?: string,
): HTMLElement {
  return h(
    "button",
    { class: `btn ${kind}`, onclick: onClick },
    h("span", { text: label }),
    kbd ? h("span", { class: "kbd", text: kbd }) : null,
  );
}

/** AgentWho — coloured dot + task name + grey label. */
function agentWho(task: AgentTask | null, label: string): HTMLElement {
  const row = h("div", { class: "who-row" });
  if (task) {
    row.append(dot(task.color, 8), h("span", { class: "n", text: task.name }));
  }
  row.append(h("span", { text: label }));
  return row;
}

function stack(padLeft: number, padRight: number, ...children: Node[]): HTMLElement {
  const el = h("div", { class: "stack" }, ...children);
  el.style.padding = `4px ${padRight}px 4px ${padLeft}px`;
  return el;
}

// ── Header ────────────────────────────────────────────────────────────────────

export function buildHeader(actions: ViewActions): ViewHost {
  const tabHome = h("button", { class: "tab", title: tl("Overview"), onclick: () => {
    if (State.visibleOverviewPanel || State.focusId === DISCORD_ID) openPill(State.mainPillId);
    else go("overview");
  } }, svg(ICONS.house, 17));
  const tabChat = h("button", { class: "tab", title: tl("Ask"), onclick: () => go("prompt") }, svg(ICONS.bubbleRound, 19));
  const tabDrop = h("button", { class: "tab", title: tl("Drop"), onclick: () => go("upload") }, svg(ICONS.plus, 16));
  // A new Claude Code session, in a project, from here (Mac: the terminal tab).
  const tabLaunch = h(
    "button",
    { class: "tab", title: tl("New Claude Code session"), onclick: () => go("launch") },
    svg(ICONS.terminal, 17, { stroke: 1.7 }),
  );
  const discordBadge = dot(DISCORD_COLOR, 5);
  discordBadge.setAttribute("aria-hidden", "true");
  const tabDiscord = h("button", {
    class: "tab tab-discord", title: "Discord", onclick: () => openPill(DISCORD_ID),
  }, svg(ICONS.discord, 17), discordBadge);
  const tabLauncher = h("button", {
    class: "tab tab-launcher", title: tl("Quick shortcuts"), "aria-label": tl("Quick shortcuts"),
    onclick: () => { actions.blip(); actions.showOverviewPanel("launcher"); },
  }, svg(ICONS.launcherGrid, 17, { stroke: 1.7 }));
  const tabSystem = h("button", {
    class: "tab tab-system", title: tl("Quick controls"), "aria-label": tl("Quick controls"),
    onclick: () => { actions.blip(); actions.showOverviewPanel("system"); },
  }, svg(ICONS.systemSliders, 17, { stroke: 1.7 }));
  const tabPulso = h("button", {
    class: "tab tab-pulso", title: "Pulso (WebRota)", "aria-label": "Pulso (WebRota)",
    onclick: () => { actions.blip(); actions.showOverviewPanel("pulso"); },
  }, svg(ICONS.radar, 17, { stroke: 1.7 }));
  const tabOpens = h("button", {
    class: "tab tab-opens", title: "Opens Manager", "aria-label": "Opens Manager",
    onclick: () => { actions.blip(); actions.showOverviewPanel("opens"); },
  }, svg(ICONS.headset, 17, { stroke: 1.7 }));
  const tabGame = h("button", {
    class: "tab tab-game", title: tl("Game Mode"), "aria-label": tl("Game Mode"),
    onclick: () => { actions.blip(); actions.showOverviewPanel("game"); },
  }, svg(ICONS.gamepad, 18, { stroke: 1.7 }));
  const tabTaiga = h("button", {
    class: "tab", title: tl("Taiga analysis"), "aria-label": tl("Taiga analysis"),
    onclick: () => { actions.blip(); actions.showOverviewPanel("taiga"); },
  }, svg(ICONS.check, 17, { stroke: 2 }));
  const tabAgenda = h("button", {
    class: "tab tab-agenda", title: tl("Reminder agenda"), "aria-label": tl("Reminder agenda"),
    onclick: () => { actions.blip(); actions.showOverviewPanel("agenda"); },
  }, svg(ICONS.timer, 17));
  const tabVault = h("button", {
    class: "tab tab-vault", type: "button", title: "Notas / Cards", "aria-label": "Notas / Cards",
    onclick: () => { actions.blip(); actions.showOverviewPanel("vault"); },
  }, svg(ICONS.noteLine, 17, { stroke: 1.7 }));

  const gearBtn = h("button", { title: tl("Settings"), onclick: () => go("settings") }, svg(ICONS.gearLine, 18, { stroke: 1.6 }));
  const soundBtn = h("button", { title: tl("Mute"), onclick: () => actions.toggleSound() }, svg(ICONS.speakerLine, 18, { stroke: 1.6 }));
  // Folds back to the compact island now, without waiting for the timer (the
  // Mac's ✕). A card waiting for an answer keeps the island open: no ✕ then.
  const closeBtn = h("button", { class: "close", title: tl("Close"), onclick: () => actions.collapse() }, svg(ICONS.xmark, 17));
  // Plan usage pills (off by default): before the gear, Claude first, as on the Mac.
  const claudePill = buildPlanPill(false);
  const codexPill = buildPlanPill(true);
  const planPills = h("div", { class: "plan-pills" }, claudePill.el, codexPill.el);
  let codexShown = false;

  function go(v: IslandViewName) {
    actions.blip();
    actions.setView(v);
  }

  function openPill(id: string) {
    closePlanCard();
    actions.setView("overview");
    actions.setFocus(id);
  }

  const el = h(
    "div",
    { id: "header" },
    h("div", { class: "tabs" }, tabHome, tabVault, tabChat, tabDrop, tabLaunch, tabDiscord, tabLauncher, tabSystem, tabPulso, tabOpens, tabGame, tabTaiga, tabAgenda),
    h("div", { class: "header-actions" }, planPills, gearBtn, soundBtn, closeBtn),
  );
  const headerActions = el.lastElementChild as HTMLElement;

  return {
    el,
    sync() {
      const v = State.view;
      const discordEnabled = State.os === "windows" && State.settings.activeIntegrations.includes(DISCORD_ID);
      const panel = State.visibleOverviewPanel;
      const onLauncher = panel === "launcher";
      const onSystem = panel === "system";
      const onDiscord = discordEnabled && v === "overview" && State.focusId === DISCORD_ID && !planCardOpen() && !panel;
      tabHome.classList.toggle("on", (v === "overview" || v === "empty") && !onDiscord && !panel);
      tabLauncher.style.display = State.os === "windows" && State.settings.launcher.enabled ? "" : "none";
      tabLauncher.classList.toggle("on", onLauncher);
      tabLauncher.setAttribute("aria-pressed", String(onLauncher));
      tabSystem.style.display = State.os === "windows" && State.settings.showSystemControls ? "" : "none";
      tabSystem.classList.toggle("on", onSystem);
      tabSystem.setAttribute("aria-pressed", String(onSystem));
      tabPulso.style.display = State.os === "windows" && State.settings.pulsoEnabled ? "" : "none";
      tabPulso.classList.toggle("on", panel === "pulso");
      tabPulso.setAttribute("aria-pressed", String(panel === "pulso"));
      tabOpens.style.display = State.os === "windows" && State.settings.opensEnabled ? "" : "none";
      tabOpens.classList.toggle("on", panel === "opens");
      tabOpens.setAttribute("aria-pressed", String(panel === "opens"));
      tabGame.style.display = State.os === "windows" ? "" : "none";
      tabGame.classList.toggle("on", panel === "game");
      tabGame.setAttribute("aria-pressed", String(panel === "game"));
      tabTaiga.style.display = State.os === "windows" ? "" : "none";
      tabTaiga.classList.toggle("on", panel === "taiga");
      tabTaiga.setAttribute("aria-pressed", String(panel === "taiga"));
      tabAgenda.style.display = State.os === "windows" ? "" : "none";
      tabAgenda.classList.toggle("on", panel === "agenda");
      tabAgenda.setAttribute("aria-pressed", String(panel === "agenda"));
      tabVault.style.display = State.os === "windows" ? "" : "none";
      tabVault.classList.toggle("on", panel === "vault");
      tabVault.setAttribute("aria-pressed", String(panel === "vault"));
      tabDiscord.classList.toggle("on", onDiscord);
      tabDiscord.setAttribute("aria-pressed", String(onDiscord));
      tabDiscord.style.display = discordEnabled ? "" : "none";
      discordBadge.style.display = Discord.unread.size ? "" : "none";
      tabDiscord.setAttribute("aria-label", Discord.unread.size
        ? `Discord · ${t("{0} unread", { 0: Discord.unread.size })}` : "Discord");
      tabChat.classList.toggle("on", v === "prompt");
      tabDrop.classList.toggle("on", v === "upload");
      tabLaunch.classList.toggle("on", v === "launch");
      gearBtn.classList.toggle("on", v === "settings");
      clear(gearBtn);
      gearBtn.append(v === "settings" ? svg(ICONS.gearFill, 18) : svg(ICONS.gearLine, 18, { stroke: 1.6 }));
      clear(soundBtn);
      soundBtn.append(svg(State.settings.soundEnabled ? ICONS.speakerLine : ICONS.speakerSlashLine, 18, { stroke: 1.6 }));
      closeBtn.style.display = State.pendingApproval ? "none" : "";
      syncPlanPills();
      el.style.opacity = v === "confused" ? "0" : "1";
    },
  };

  function syncPlanPills() {
    const claudeOn = claudePillVisible();
    const codexOn = codexPillVisible();
    claudePill.el.style.display = claudeOn ? "" : "none";
    codexPill.el.style.display = codexOn ? "" : "none";
    planPills.classList.toggle("on", claudeOn || codexOn);
    // Both pills: the right side tightens so it still clears the screen edge.
    headerActions.classList.toggle("both-plans", claudeOn && codexOn);
    if (claudeOn) claudePill.sync();
    if (codexOn) codexPill.sync();
    // Codex is asked when its pill comes into view (stale answers only).
    const shown = codexOn && State.mode === "expanded";
    if (shown && !codexShown) refreshCodexPlanUsage();
    codexShown = shown;
  }
}

// ── Overview ──────────────────────────────────────────────────────────────────

function buildOverview(actions: ViewActions): ViewHost {
  /** The diff open in the left card (a FileDiff id), as activeDiffId on macOS. */
  let activeDiffId: number | null = null;
  const closeDiff = () => {
    if (activeDiffId == null) return;
    activeDiffId = null;
    State.notify();
  };
  const ticker = new Ticker((diffId) => {
    actions.blip();
    activeDiffId = diffId;
    State.notify();
  });
  const who = h("div", { class: "who" });
  const tickerBody = h("div", { class: "card-body" }, who, ticker.el);
  const leftBody = h("div", { class: "left-body" });
  const jump = h(
    "button",
    { class: "icon-btn jump", title: tl("Open"), onclick: () => actions.openTarget() },
    svg(ICONS.arrowUpRight, 12),
  );
  const left = card(null, leftBody, jump);
  const pills = h("div", { class: "pills" });
  const pontoPill = h("button", {
    class: "pill pill-ponto", type: "button", title: "Ponto Meu", "aria-label": "Ponto Meu",
    onclick: () => { actions.blip(); actions.showOverviewPanel("ponto"); },
  }, createServiceMochi("ponto", 22));
  const right = card(null, pills);
  // Opened from a plan pill in the header: stands in for the left card.
  const plan = new PlanCard();
  let planTimer: number | null = null;
  // Spotify's card is kept and updated in place: the progress bar
  // runs on, and a slider being dragged must not be rebuilt under the pointer.
  const spotifyCard = buildSpotifyCard({
    keyboard: (on) => actions.keyboard(on),
    holdOpen: (on) => actions.holdOpen(on, "spotify"),
    openSettings: () => void Bridge.openSettingsWindow("integrations"),
  });
  const launcher = buildLauncher(actions.collapse, () => void Bridge.openSettingsWindow("shortcuts"));
  const system = buildSystemControls();
  const pulso = buildPulsoCard(actions.keyboard, () => void Bridge.openSettingsWindow("integrations"));
  const opens = buildOpensCard(actions.keyboard, (on) => actions.holdOpen(on, "opens"));
  const game = buildGameModeCard(actions.setGameModeEnabled);
  const ponto = buildPontoCard({
    holdOpen: (on) => actions.holdOpen(on, "ponto"),
    keyboard: actions.keyboard,
  });
  const taiga = buildTaigaPanel({
    compact: true,
    openFull: () => void Bridge.openSettingsWindow("taiga"),
    keyboard: actions.keyboard,
    holdOpen: (on) => actions.holdOpen(on, "taiga"),
  });
  const agenda = buildAgenda({
    compact: true,
    keyboard: actions.keyboard,
    holdOpen: (on) => actions.holdOpen(on, "agenda"),
  });
  const vault = buildVaultPanel({
    keyboard: actions.keyboard,
    holdOpen: (on) => actions.holdOpen(on, "vault"),
  });
  const media = buildSystemMediaCard(actions.compactMedia);
  const panels = { launcher, system, pulso, opens, game, ponto, taiga, agenda, vault, media };
  // WhatsApp's card too: its reply field keeps the draft and the keyboard while messages arrive.
  // Mail's card too (classic Outlook): the search field keeps its text and the keyboard.
  const mailCard = buildMailCard({ keyboard: (on) => actions.keyboard(on) });
  const discordCard = buildDiscordCard(() => actions.openSettingsWindow());
  const whatsappCard = buildWhatsAppCard({
    openSettings: () => actions.openSettingsWindow(),
    keyboard: (on) => actions.keyboard(on),
    holdOpen: (on) => actions.holdOpen(on, "whatsapp"),
  });
  const yandexMusicCard = buildYandexMusicCard();
  let yandexMusicPill: YandexMusicPillHost | null = null;

  const el = h("div", { class: "view overview" },
    h("div", { class: "left" }, left),
    h("div", { class: "right" }, right),
  );

  let pillIds = "";
  let detailOpen = false;
  let lastFocus: string | null = null;
  let mode: "ticker" | "card" | "plan" | "diff" | "spotify" | "whatsapp" | "discord" | "mail" | "yandex" | OverviewPanel | null = null;
  let cardMotion: Animation | undefined;
  let cardKey = "";
  /** The list row highlighted at the last sync, to scroll only when it moves. */
  let shownSelection: number | null = null;

  const syncPanelVisibility = () => {
    const panel = !State.paused && !planCardOpen() && !document.hidden ? State.visibleOverviewPanel : null;
    taiga.sync(panel === "taiga");
    agenda.sync(panel === "agenda");
    vault.sync(panel === "vault");
  };
  // The overview is no longer synced after it closes, so stop activity on the state change.
  State.subscribe(() => {
    if (State.visibleOverviewPanel !== "ponto" || State.paused) ponto.sync(false);
    syncPanelVisibility();
    syncPlanTimer();
    if (activeDiffId != null && (State.view !== "overview" || State.mode !== "expanded")) {
      activeDiffId = null;
    }
  });
  document.addEventListener("visibilitychange", syncPlanTimer);
  document.addEventListener("visibilitychange", syncPanelVisibility);
  // Escape steps back out of the diff before it closes the island.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || activeDiffId == null || State.view !== "overview") return;
      e.stopImmediatePropagation();
      closeDiff();
    },
    true,
  );

  const hooks: IntegrationCardHooks = {
    get detailOpen() {
      return detailOpen;
    },
    openDetail() {
      detailOpen = true;
      cardKey = "";
      State.notify();
    },
    closeDetail() {
      detailOpen = false;
      cardKey = "";
      State.notify();
    },
    openSettings: () => actions.openSettingsWindow(),
  };

  /** The countdowns move every 30 s while a card is open, and only then. */
  function syncPlanTimer() {
    const visible = State.mode === "expanded" && State.view === "overview" &&
      planCardOpen() && !State.paused && !document.hidden;
    if (!visible) {
      if (planTimer != null) window.clearTimeout(planTimer);
      planTimer = null;
      return;
    }
    if (planTimer != null) return;
    planTimer = window.setTimeout(() => {
      planTimer = null;
      if (State.mode === "expanded" && State.view === "overview" &&
          planCardOpen() && !State.paused && !document.hidden) State.notify();
    }, 30_000);
  }

  return {
    el,
    tick(nowMs: number) {
      if (mode !== "ticker") return false;
      ticker.tick(nowMs);
      return ticker.animating;
    },
    syncGameMetrics: game.syncMetrics,
    command(command) {
      if (State.visibleOverviewPanel) return;
      if (command === "openSelection") {
        // Ctrl+O: what a click on the highlighted row does.
        if (mode !== "card" || State.cardSelection == null) return;
        openRow(listRows(leftBody)[State.cardSelection]);
        return;
      }
      // Ctrl+E (⌘E, islandToggleDiff): closes the diff that is open, else
      // opens the focused pill's latest edit.
      if (activeDiffId != null) {
        closeDiff();
        return;
      }
      const task = State.focusTask;
      const diffs = task ? State.sessionDiffs.get(task.id) : undefined;
      const last = diffs?.[diffs.length - 1];
      if (last?.id == null) return;
      activeDiffId = last.id;
      State.notify();
    },
    sync() {
      const task = State.focusTask;
      const previousMode = mode;
      const focusChanged = (task?.id ?? null) !== lastFocus;
      if (focusChanged) {
        lastFocus = task?.id ?? null;
        detailOpen = false;
        activeDiffId = null;
        cardKey = "";
        mode = null;
      }

      // A workspace or agent pill with a live session keeps the ticker; every
      // other pill shows its own card, exactly like IntegrationCardView.
      const sessionActive = task != null && hasSessionTicker(task);

      const planOpen = planCardOpen();
      if (mode === "plan" && !planOpen) {
        mode = null;
        cardKey = "";
      }
      syncPlanTimer();

      // A diff that has since been dropped (cap, expiry, session end) just closes.
      const diff = task && activeDiffId != null ? State.findDiff(task.id, activeDiffId) : null;
      if (!diff) activeDiffId = null;

      if (planOpen) {
        if (mode !== "plan") {
          clear(leftBody);
          leftBody.append(plan.el);
          mode = "plan";
        }
        plan.sync();
      } else if (State.visibleOverviewPanel) {
        const panel = State.visibleOverviewPanel;
        if (mode !== panel) {
          clear(leftBody);
          leftBody.append(panels[panel].el);
          mode = panel;
          cardKey = "";
        }
        if (panel === "launcher") launcher.sync();
        if (panel === "pulso") pulso.sync();
        if (panel === "opens") opens.syncPauseTimer();
        if (panel === "game") game.sync();
        if (panel === "ponto") ponto.sync(!State.paused);
        if (panel === "taiga" || panel === "agenda" || panel === "vault") syncPanelVisibility();
        if (panel === "media") media.sync();
      } else if (task && diff) {
        const key = `diff~${task.id}~${diff.id}`;
        if (key !== cardKey) {
          cardKey = key;
          mode = "diff";
          clear(leftBody);
          leftBody.append(buildDiffCard(diff, {
            dismiss: () => {
              actions.blip();
              closeDiff();
            },
            open: (path) => void Bridge.openFileInVSCode(path),
          }));
        }
      } else if (task && sessionActive) {
        if (mode !== "ticker") {
          clear(leftBody);
          leftBody.append(tickerBody);
          mode = "ticker";
          cardKey = "";
        }
        clear(who);
        // The agent's name is already the pill's: the label says what kind of
        // pill it is, as on the Mac (PillDefinition.sessionSubtitle).
        who.append(
          dot(task.color, 7),
          h("span", { class: "name", text: task.name }),
          h("span", { class: "tool", text: t(sessionSubtitle(task.id)) }),
        );
        if (task.steps.length > 1) {
          who.append(h("span", {
            class: "count",
            text: `${Math.min(task.stepIndex + 1, task.steps.length)}/${task.steps.length}`,
          }));
        }
        ticker.sync(task);
      } else if (task && task.id === SPOTIFY_ID) {
        // Its own card for every state: playing, idle, not installed.
        if (mode !== "spotify") {
          clear(leftBody);
          leftBody.append(spotifyCard.el);
          mode = "spotify";
          cardKey = "";
        }
        spotifyCard.sync();
      } else if (task && task.id === MAIL_ID) {
        if (mode !== "mail") {
          clear(leftBody);
          leftBody.append(mailCard.el);
          mode = "mail";
          cardKey = "";
        }
        mailCard.sync();
      } else if (task?.id === DISCORD_ID) {
        if (mode !== "discord") {
          clear(leftBody);
          leftBody.append(discordCard.el);
          mode = "discord";
          cardKey = "";
        }
        discordCard.sync();
      } else if (task && task.id === WHATSAPP_ID) {
        // Its own card in every state: not linked, no message, conversations, one open.
        if (mode !== "whatsapp") {
          clear(leftBody);
          leftBody.append(whatsappCard.el);
          mode = "whatsapp";
          cardKey = "";
        }
        whatsappCard.sync();
      } else if (task && task.id === YANDEX_MUSIC_ID) {
        if (mode !== "yandex") {
          clear(leftBody);
          leftBody.append(yandexMusicCard.el);
          mode = "yandex";
          cardKey = "";
        }
        yandexMusicCard.sync();
      } else if (task) {
        const info = State.integrations[task.id];
        const key = [
          language(), task.id, task.color, detailOpen, task.state, task.steps.join("|"),
          info?.loaded, info?.error, info?.configured,
          JSON.stringify(info?.data ?? {}),
        ].join("~");
        if (key !== cardKey) {
          cardKey = key;
          mode = "card";
          clear(leftBody);
          leftBody.append(renderIntegrationCard(task, hooks));
        }
      }

      if (previousMode !== null && (mode !== previousMode || focusChanged) && !document.hidden &&
          !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        cardMotion?.cancel();
        cardMotion = leftBody.animate?.(
          [{ opacity: 0.68, transform: "translateY(5px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration: 260, easing: "cubic-bezier(0.22, 0.72, 0.3, 1)" },
        );
      }

      jump.style.display = detailOpen || mode === "plan" || mode === "diff" || State.visibleOverviewPanel ? "none" : "";

      // Ctrl+↓ Ctrl+↑ walk the open GitHub list (cardItemCount / cardSelection).
      const rows = mode === "card" ? listRows(leftBody) : [];
      State.cardItemCount = rows.length;
      if (State.cardSelection != null && State.cardSelection >= rows.length) State.cardSelection = null;
      highlightRow(rows, State.cardSelection, State.cardSelection !== shownSelection);
      shownSelection = State.cardSelection;

      const panelOpen = State.visibleOverviewPanel !== null;
      const others = panelOpen ? [...State.tasks] : State.otherTasks;
      if (State.whatsappComposing || (!State.pendingApproval && State.approvalQueue.length > 0)) {
        const priority = (task: AgentTask) => {
          const badge = overviewPillBadge(task);
          return badge === "approval" ? 2 : Number(!!badge);
        };
        others.sort((a, b) => priority(b) - priority(a));
      }
      const visiblePills = others.slice(0, panelOpen ? 5 : 4);
      const hasPonto = State.os === "windows";
      pontoPill.setAttribute("aria-pressed", String(mode === "ponto"));
      pills.classList.toggle("pills-with-ponto", hasPonto && visiblePills.length >= 4);
      pills.classList.toggle("pills-full", hasPonto && visiblePills.length === 5);
      const pillKey = JSON.stringify([hasPonto, language(), ...visiblePills.map((task) => [
        task.id, task.name, task.color, overviewPillBadge(task),
        task.id === WHATSAPP_ID ? WhatsApp.view.unread : null,
        task.id === SPOTIFY_ID ? State.spotifyPlaying : null,
      ])]);
      if (pillKey !== pillIds) {
        pillIds = pillKey;
        clear(pills);
        yandexMusicPill = null;
        for (const task of visiblePills) {
          if (task.id === YANDEX_MUSIC_ID) {
            yandexMusicPill = buildYandexMusicPill(task, () => actions.setFocus(task.id));
            pills.append(yandexMusicPill.el);
          } else {
            pills.append(buildPill(task, actions));
          }
        }
        if (hasPonto) pills.append(pontoPill);
      }
      yandexMusicPill?.sync();
    },
  };
}

/**
 * IntegrationCardView.agentSessionActive: a workspace tool or an agent — or
 * any other tagged agent — with something going on.
 */
export function hasSessionTicker(task: AgentTask): boolean {
  // A pill made for an agent's session (Gemini CLI, Codex… not declared) only
  // exists while that session does: it keeps the ticker from the first event.
  if (task.source === "agent" && !task.isIntegration) return true;
  const category = pillDefinition(task.id)?.category;
  const isSession = category === "workspace" || category === "agent" ||
    (category == null && task.id.startsWith("agent_"));
  return isSession && (task.state !== "idle" || task.steps.length > 0);
}

function overviewPillBadge(task: AgentTask) {
  if (State.approvalQueue.some((req) => req.pillId === task.id)) return "approval";
  if (task.id === DISCORD_ID) return Discord.unread.size ? "finished" : null;
  return task.pillBadge;
}

function buildPill(task: AgentTask, actions: ViewActions): HTMLElement {
  const label = pillDefinition(task.id)?.name ?? task.name;
  const unread = task.id === WHATSAPP_ID ? WhatsApp.view.unread : 0;
  const playing = State.spotifyPlaying;
  const service = task.id === SPOTIFY_ID ? "spotify" : task.id === WHATSAPP_ID ? "whatsapp" : null;
  const color = service ? SERVICE_MOCHI_COLORS[service] : task.color;
  const accessibleLabel = unread > 0 ? `${label} · ${t("{0} unread", { 0: unread })}`
    : service === "spotify" && Spotify.state.track ? (playing ? t("Spotify is playing") : t("Spotify is paused")) : label;
  const mochi = service ? createServiceMochi(service, 22, playing) : createMiniBot(task, 22);
  const pill = h(
    "button",
    { class: "pill", type: "button", title: accessibleLabel, "aria-label": accessibleLabel, onclick: () => actions.setFocus(task.id) },
    mochi,
  );
  pill.style.borderColor = `${color}24`;
  pill.addEventListener("mouseenter", () => {
    pill.style.background = `${color}2e`;
    pill.style.borderColor = `${color}8c`;
    pill.style.boxShadow = `0 2px 10px ${color}59`;
  });
  pill.addEventListener("mouseleave", () => {
    pill.style.background = "";
    pill.style.borderColor = `${color}24`;
    pill.style.boxShadow = "";
  });

  const pillBadge = overviewPillBadge(task);
  if (unread > 0) {
    pill.append(h("span", { class: "pill-unread-count", text: unread > 99 ? "99+" : String(unread), "aria-hidden": "true" }));
  }
  if (pillBadge && (unread === 0 || pillBadge !== "finished")) {
    const colors = { approval: "#F5A524", notice: "#F5A524", finished: task.id === DISCORD_ID ? DISCORD_COLOR : "#22C55E", error: "#F4505E" } as const;
    const icons = { approval: ICONS.bang, notice: ICONS.bang, finished: ICONS.check, error: ICONS.xmark } as const;
    const inner = h("i", { style: `background:${colors[pillBadge]}` }, svg(icons[pillBadge], 6, { stroke: pillBadge === "finished" ? 3 : 0 }));
    const badge = h("span", { class: "pill-badge", "aria-hidden": "true" }, inner);
    badge.style.boxShadow = `0 0 4px ${colors[pillBadge]}99`;
    pill.append(badge);
  }
  return pill;
}

// ── Empty ─────────────────────────────────────────────────────────────────────

function buildEmpty(actions: ViewActions): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 118px;flex-direction:row;align-items:center;gap:16px" },
    h(
      "div",
      { style: "display:flex;flex-direction:column;gap:5px" },
      h("div", { class: "title", text: tl("Nothing running right now.") }),
      h("div", { class: "sub", text: tl("Drop a file or window, or ask me anything.") }),
    ),
    h("div", { class: "grow" }),
    btn(tl("Ask Claude"), "primary", () => actions.setView("prompt")),
  );
  return { el: h("div", { class: "view" }, card(null, body)), sync() {} };
}

// ── Approval ──────────────────────────────────────────────────────────────────

/** How long a fresh permission card ignores clicks on its buttons. */
const CLICK_GUARD_MS = 600;

/**
 * The ⌃ in the corner of a waiting card: folds the island to its compact size
 * and leaves the request waiting — nothing is answered (Mac #290). Opening the
 * island again brings the card back.
 */
function foldButton(actions: ViewActions): HTMLElement {
  return h(
    "button",
    { class: "icon-btn fold", title: tl("Later — keep it waiting"), onclick: () => actions.foldApproval() },
    svg(ICONS.chevronUp, 8, { stroke: 2.4 }),
  );
}

function buildApproval(actions: ViewActions): ViewHost {
  const who = h("div");
  const code = h("div", { class: "code" });
  const row = h("div", { class: "actions" });
  const el = h("div", { class: "view" },
    card("amber", stack(116, 16, who, code, row), foldButton(actions)));
  let rowKey = "";
  // The card pops up under a cursor that was busy with something else: a click
  // meant for the window underneath must not land on Allow. Clicks in the first
  // moments after a new request appears are ignored.
  let shownFor: string | null = null;
  let shownAt = 0;
  const guarded = (d: "allow" | "deny") => () => {
    if (performance.now() - shownAt < CLICK_GUARD_MS) return;
    actions.decide(d);
  };
  const inTerminal = () => {
    if (performance.now() - shownAt < CLICK_GUARD_MS) return;
    actions.answerInTerminal();
  };
  return {
    el,
    sync() {
      const req = State.pendingApproval?.requestId ?? null;
      if (req !== shownFor) {
        shownFor = req;
        shownAt = performance.now();
      }
      clear(who);
      who.append(agentWho(State.focusTask, t("needs permission")));
      // The whole point of approving here rather than in the terminal: this line
      // is the command, the file path or the URL being authorised, not just the
      // name of the tool asking.
      code.textContent = State.pendingApproval?.command || State.pendingApproval?.tool || "…";
      // Two buttons, built once per kind of card. Rebuilding them between a
      // mouse-down and a mouse-up would swallow the click. "Always" is gone until
      // the remembered-rules list exists to back it. Antigravity waits on the card:
      // a third button hands the command back to its own prompt in the terminal,
      // where its "Always allow" lives (as on the Mac).
      const agy = State.pendingApproval?.pillId === "agent_antigravity";
      const key = agy ? "agy" : "built";
      if (rowKey === key) return;
      rowKey = key;
      clear(row);
      row.append(
        btn(tl("Deny"), "secondary", guarded("deny"), "N"),
        btn(tl("Allow"), "primary", guarded("allow"), "Y"),
      );
      if (agy) row.append(btn(tl("Reply in terminal"), "secondary", inTerminal));
    },
  };
}

// ── Question ──────────────────────────────────────────────────────────────────

function buildQuestion(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title question-text" });
  const row = h("div", { class: "actions options" });
  const fold = foldButton(actions);
  const el = h("div", { class: "view" }, card("cyan", stack(116, 16, who, title, row), fold));

  // Where we are in the request on screen: which question, what is answered so
  // far, and what is ticked in a pick-several question.
  let requestId = "";
  let index = 0;
  let answers: Record<string, string | string[]> = {};
  let picked = new Set<string>();
  // The buttons are only rebuilt when what they show changes: rebuilding them
  // between a mouse-down and a mouse-up would swallow the click.
  let rowKey = "";

  const next = (question: string, answer: string | string[], total: number) => {
    answers[question] = answer;
    picked = new Set();
    index += 1;
    if (index >= total) actions.answer(answers);
    else State.notify();
  };

  return {
    el,
    sync() {
      const questions = State.pendingApproval?.questions;
      clear(who);
      // Only a request that is waiting can be folded away and come back.
      fold.style.display = State.pendingApproval ? "" : "none";

      // A question that arrived as a notification has nothing to pick from.
      if (!questions) {
        who.append(agentWho(State.focusTask, t("is asking a question")));
        const task = State.focusTask;
        title.textContent = (task && lastTextStep(task.steps)) ?? t("Claude needs an answer.");
        if (rowKey !== "terminal") {
          rowKey = "terminal";
          clear(row);
          row.append(h("div", { class: "sub", text: tl("Answer it in your terminal.") }));
        }
        return;
      }

      if (State.pendingApproval!.requestId !== requestId) {
        requestId = State.pendingApproval!.requestId;
        index = 0;
        answers = {};
        picked = new Set();
      }
      const q = questions[Math.min(index, questions.length - 1)];
      const asking = questions.length > 1
        ? t("is asking ({index} of {total})", { index: index + 1, total: questions.length })
        : t("is asking");
      who.append(agentWho(State.focusTask, asking));
      title.textContent = q.question;
      title.title = q.question;

      const key = `${requestId}:${index}:${[...picked].join("|")}`;
      if (rowKey === key) return;
      rowKey = key;
      clear(row);
      for (const option of q.options) {
        const on = picked.has(option.label);
        const button = btn(option.label, on ? "primary" : "secondary", () => {
          if (!q.multiSelect) {
            next(q.question, option.label, questions.length);
            return;
          }
          if (on) picked.delete(option.label);
          else picked.add(option.label);
          State.notify();
        });
        if (option.description) button.title = option.description;
        row.append(button);
      }
      if (q.multiSelect) {
        const done = btn(tl("Done"), "primary", () => {
          if (picked.size > 0) next(q.question, [...picked], questions.length);
        });
        if (picked.size === 0) done.classList.add("off");
        row.append(done);
      }
      row.append(
        h("button", {
          class: "link-btn",
          style: "color:#8e939c",
          text: tl("Answer in terminal"),
          onclick: () => actions.answerInTerminal(),
        }),
      );
    },
  };
}

// ── Error ─────────────────────────────────────────────────────────────────────

function buildError(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title" });
  const detail = h("div", { class: "detail" });
  const row = h("div", { class: "actions" },
    btn(tl("Retry"), "primary", () => actions.setView(State.defaultView())),
    btn(tl("Open in n8n"), "secondary", () => actions.openUrl("")),
  );
  const el = h("div", { class: "view" }, card("red", stack(116, 16, who, title, detail, row)));
  return {
    el,
    sync() {
      const task = State.focusTask;
      clear(who);
      // agentWho already shows an agent's name: its label is just the kind.
      const whoLabel = task?.source === "n8n" ? "n8n" : task?.source === "agent" ? t("Agent") : "Claude Code";
      who.append(agentWho(task, whoLabel));
      title.textContent = task?.source === "n8n" ? t("Workflow stopped.") : t("Session stopped on an error.");
      detail.textContent = (task && lastTextStep(task.steps)) ?? t("No detail available.");
    },
  };
}

// ── Finished ──────────────────────────────────────────────────────────────────

function buildFinished(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title one-line" });
  const open = btn(tl("Open terminal"), "primary", () => actions.openTerminal());
  const row = h("div", { class: "actions" },
    open,
    btn(tl("OK"), "secondary", () => actions.collapse()),
  );
  const el = h("div", { class: "view" }, card("green", stack(116, 16, who, title, row)));
  return {
    el,
    sync() {
      clear(who);
      const agent = State.focusTask?.source === "agent";
      who.append(agentWho(State.focusTask, agent ? t("finished") : t("Claude Code finished")));
      // The final message, else the last step that is not a diff (FinishedView).
      const task = State.focusTask;
      title.textContent = task?.finalLine || (task && lastTextStep(task.steps)) || t("Session finished");
      // Sessions from the Claude desktop app live there, not in a terminal.
      const label = task?.id === "agent_claude-desktop" ? t("Open Claude") : t("Open terminal");
      const span = open.firstElementChild as HTMLElement;
      if (span.textContent !== label) span.textContent = label;
    },
  };
}

// ── Confused ──────────────────────────────────────────────────────────────────

function buildConfused(): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 128px" },
    h("div", { class: "title", text: tl("Too many hits at once.") }),
    h("div", { class: "sub", text: tl("Give me a sec — back to work in three seconds.") }),
  );
  return { el: h("div", { class: "view" }, card("pink", body)), sync() {} };
}

// ── Note ──────────────────────────────────────────────────────────────────────

function buildNote(): ViewHost {
  const title = h("div", { class: "title" });
  const el = h("div", { class: "view" }, card(null, h("div", { class: "stack", style: "padding:0 18px 0 98px" }, title)));
  return {
    el,
    sync() {
      title.textContent = State.noteMessage ?? "";
    },
  };
}

// ── In-island settings ────────────────────────────────────────────────────────

function buildSettings(actions: ViewActions): ViewHost {
  const soundSwitch = h("button", { class: "switch", onclick: () => actions.toggleSound() });
  const volume = h("input", {
    type: "range", min: "0", max: "0.2", step: "0.005",
    oninput: (e: Event) => actions.setVolume(Number((e.target as HTMLInputElement).value)),
  }) as HTMLInputElement;
  const autoLabel = h("span", {});
  const segButtons = [10, 15, 30].map((s) =>
    h("button", { onclick: () => actions.setAutoClose(s) }, `${s}s`),
  );
  const autoCloseRow = h("div", { class: "settings-row" }, svg(ICONS.timer, 12), autoLabel,
    h("div", { class: "seg" }, ...segButtons));
  const claudeBadge = h("span", { class: "status-badge" });
  const apiBadge = h("span", { class: "status-badge" });

  const rows = h(
    "div",
    { class: "settings-rows" },
    h("div", { class: "settings-row" }, soundSwitch, h("span", { text: tl("Sound") }), volume),
    autoCloseRow,
    h(
      "div",
      { class: "settings-row", style: "gap:14px" },
      claudeBadge,
      apiBadge,
      h("div", { class: "grow" }),
      h("button", {
        class: "link-btn",
        style: "color:#8e939c;font-size:11.5px",
        text: tl("Settings…"),
        onclick: () => actions.openSettingsWindow(),
      }),
    ),
  );

  const el = h("div", { class: "view" },
    card(null, h("div", { class: "stack", style: "padding:14px 16px 14px 84px" }, rows)));

  return {
    el,
    sync() {
      const s = State.settings;
      soundSwitch.classList.toggle("on", s.soundEnabled);
      volume.value = String(s.soundVolume);
      volume.style.opacity = s.soundEnabled ? "1" : "0.4";
      autoCloseRow.style.display = State.os === "windows" ? "none" : "";
      autoLabel.textContent = t("Auto-close · {seconds}s", { seconds: Math.round(s.autoCloseInterval) });
      segButtons.forEach((b, i) => b.classList.toggle("on", s.autoCloseInterval === [10, 15, 30][i]));
      clear(claudeBadge);
      claudeBadge.append(
        dot(s.hooksInstalled ? "#22C55E" : "#F4505E", 6),
        h("span", { text: "Claude Code" }),
      );
      clear(apiBadge);
      apiBadge.append(dot("#F4505E", 6), h("span", { text: "API" }));
    },
  };
}

// ── Placeholders filled in later stages ───────────────────────────────────────

function buildPlaceholder(title: Msg, sub: string): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 118px" },
    h("div", { class: "title", text: title }),
    h("div", { class: "sub", text: sub }),
  );
  return { el: h("div", { class: "view" }, card(null, body)), sync() {} };
}

// ── Registry ──────────────────────────────────────────────────────────────────

export function buildViews(
  actions: ViewActions,
  onChatHeightChange: () => void,
): Map<IslandViewName, ViewHost> {
  const map = new Map<IslandViewName, ViewHost>();
  map.set("overview", buildOverview(actions));
  map.set("empty", buildEmpty(actions));
  map.set("approval", buildApproval(actions));
  map.set("question", buildQuestion(actions));
  map.set("error", buildError(actions));
  map.set("finished", buildFinished(actions));
  map.set("confused", buildConfused());
  map.set("note", buildNote());
  map.set("settings", buildSettings(actions));
  map.set("prompt", buildPrompt(onChatHeightChange));
  map.set("upload", buildUpload());
  map.set("uploading", buildUploading());
  map.set("choose", buildChoose(actions));
  map.set("recap", buildRecap(actions));
  map.set("wardrobe", buildWardrobe(actions));
  map.set("update", buildUpdate());
  map.set("whatsNew", buildWhatsNew());
  map.set("launch", buildLaunch(actions));
  // Not in the Windows v1: sending a file by email, window attach + web result.
  map.set("mail", buildPlaceholder(tl("Sending by email isn't in this version."), ""));
  map.set("searching", buildPlaceholder(tl("Claude is searching…"), ""));
  map.set("result", buildPlaceholder(tl("Result"), ""));
  return map;
}
