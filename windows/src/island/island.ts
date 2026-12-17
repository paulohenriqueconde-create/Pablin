// The island: DOM shell, sizing animation, Mochi placement, mouse handling.
// Mirrors IslandRootView.swift + IslandWindowController.swift.

import { Tracked, Spring, clamp } from "../core/anim";
import { Bridge, IS_TAURI, onDragDrop, type DragDropPayload } from "../core/bridge";
import {
  CLOSED_BOT_D, CLOSED_H, closedContent, closedIsland, closedWidth, type ClosedContent,
} from "../core/closed";
import {
  EXPANDED_CORNER, EXPANDED_W, NOTCH_W, PANEL_H, PANEL_W,
  ROUNDED_CORNER, SIDE_CLOCK_H, SIDE_BUBBLE_SIZE, botGlowOpacity, botPosition, chatPromptHeight,
  islandContainsPoint, islandOrigin, islandSize,
  QUESTION_PICKER_H,
  type BotEmoteName, type IslandEdge, type IslandMode, type IslandViewName,
} from "../core/layout";
import { Sound } from "../core/sound";
import { GAME_HUD_HEIGHT, GAME_HUD_WIDTH, type GameModeSnapshot } from "../core/gamemode";
import { State, WINDOWS_ISLAND_TIMINGS, type AgentTask, type OverviewPanel } from "../core/state";
import { SPOTIFY_ID, Spotify, islandDances, type CompactMedia } from "../core/spotify";
import { DISCORD_ID } from "../core/discord";
import { WHATSAPP_ID } from "../core/whatsapp";
import { opensPauseElapsed } from "../core/opens";
import { YANDEX_MUSIC_ID, yandexIslandDances } from "../core/yandex-music";
import { BotEngine, hexToRGB } from "../mochi/engine";
import { buildHeadset } from "../mochi/headset";
import { Greeting } from "../mochi/greeting";
import { createCssMochi, createMiniBot, setCssMochiEye, setCssMochiOutfit, syncMiniBotStates } from "../mochi/minibots";
import { createServiceMochi, SERVICE_MOCHI_COLORS, SERVICE_MOCHI_IDS, serviceBadge, type ServiceMochi } from "../mochi/service-bots";
import { SeasonCache, mochiOutfitSelection, parseOutfit } from "../mochi/wardrobe";
import { glowColor } from "../mochi/skin-outfits";
import { UploadCanvas } from "../upload/canvas";
import { USC, UploadSeq, uploadProgressCurve } from "../upload/sequence";
import { dominantPct, planColor } from "../core/plan";
import { language, t, tl } from "../i18n/i18n";
import { claudeCompactPillVisible, closePlanCard, openPlanColor, planCardOpen } from "../views/usage";
import { buildHeader, buildViews, type ViewActions, type ViewHost } from "../views/views";
import { buildGameHud } from "../views/gamemode";
import { buildOpensIncomingCall } from "../views/opens-call";
import { OpensCalls, OpensPause } from "./opens";
import { h, svg } from "../views/dom";
import { ICONS } from "../views/icons";
import { buildSessionDropList, type SessionDropList } from "../views/session-drop";
import { DROP_TEXT_RIGHT_WITH_LIST, dropTargetAt, dropTargets } from "../core/launch";
import { IslandStateMachine } from "./fsm";
import { refreshHookPills } from "./integrations";
import { restoreAlertFocus } from "./hooks";
import { DesktopLink } from "./desktop";
import type { ViewCommand } from "./shortcuts";
import { DRAG_THRESHOLD } from "../mochi/desktop-logic";
import { Updates } from "./update";
import { UPDATE_BLUE, showsUpdateHint } from "../whats-new/whats-new";

const BOT_OVERHANG = 40;
const CSS_BOT_SIZE = 58;
const UPDATE_BLUE_RGB = hexToRGB(UPDATE_BLUE);
const CLAUDE_DESKTOP_ID = "agent_claude-desktop";

/** The window a session runs in; sessions from the Claude desktop app live there, not in a terminal. */
function openSessionWindow(task: AgentTask | null | undefined) {
  if (task?.id === CLAUDE_DESKTOP_ID) void Bridge.openClaudeDesktop();
  else void Bridge.openSession(task?.sessionId ?? null, task?.sessionCwd ?? null);
}

/** Extra canvas on each side of Mochi, for the witch hat's brim and the Santa hat's tip. */
const BOT_SIDE = 40;
const BOT_TOP = 28;
/** The bot canvas's smallest bitmap (see drawBot): the biggest Mochi of the island. */
const BOT_CANVAS_MIN = 120;
/** Same margin as the Rust hit test (src-tauri/src/island.rs). */
const HIT_MARGIN = 14;

/** The views with a text field: the island takes the keyboard while one is on. */
const TYPING_VIEWS: ReadonlySet<IslandViewName> = new Set(["prompt", "launch"]);

/** The three views the drop sequence owns; leaving them stops the engine. */
const UPLOAD_VIEWS: ReadonlySet<IslandViewName> = new Set(["upload", "uploading", "choose"]);

/** Seconds between the drop and the moment the progress bar starts filling. */
const PRE_PROGRESS = USC.T_PROG_START - USC.T_DROP;

const modeOrder = (m: IslandMode) => (m === "hidden" ? 0 : m === "compact" ? 1 : 2);

/** Width the compact island gains for the plan pill next to the clock. */
const COMPACT_PLAN_ROOM = 64;

/** Mochi in the compact island under GNOME's panel: small enough to show whole. */
const COMPACT_BOT_D_PANEL = 13;

type NotificationSource = typeof DISCORD_ID | typeof WHATSAPP_ID;

export class Island {
  readonly fsm = new IslandStateMachine();
  /** Mochi on the desktop: his life cycle and the drag out of the island. */
  readonly desktop: DesktopLink;

  private root: HTMLElement;
  private islandEl!: HTMLElement;
  private clipEl!: HTMLElement;
  private contentEl!: HTMLElement;
  private viewsEl!: HTMLElement;
  private botCanvas!: HTMLCanvasElement;
  private serviceBadgeSlot!: HTMLElement;
  private cssBot!: HTMLElement;
  private botGlow!: HTMLElement;
  private readonly headset = buildHeadset();
  private readonly incomingCall = buildOpensIncomingCall(true);
  private greetingCanvas!: HTMLCanvasElement;
  private miniGrid!: HTMLElement;
  private clockEl!: HTMLElement;
  private sideStatus!: HTMLElement;
  private clockText!: HTMLElement;
  private agendaAlert!: HTMLButtonElement;
  private agendaReminder: { title: string; count: number } | null = null;
  private clockDetail!: HTMLElement;
  private musicIndicator!: HTMLElement;
  private clockTimer?: number;
  private compactPauseTimer?: number;
  private currentMedia: CompactMedia | null = null;
  private notificationPreview: { source: NotificationSource; text: string } | null = null;
  private notificationPreviewTimer: number | null = null;
  /** The closed island's one line (core/closed.ts), and what it last showed. */
  private closedEl!: HTMLElement;
  private closedDot!: HTMLElement;
  private closedText!: HTMLElement;
  private gameHud = buildGameHud();
  private closedKey = "";
  private paintedGeometry = { w: 0, h: 0, radius: -1, inset: -1, edge: "top" as IslandEdge, bubble: false };
  private taigaWindow = false;
  private sideWindowCompact = false;
  private nativeSizing = false;
  private pendingNativeSize: [boolean, number?, number?, boolean?] | null = null;
  private sideCallVisible = false;
  /** Width of the closed island for what it shows now. */
  private closedW = 120;
  /** Mochi's little life in the closed island: where he looks, and until when
   *  the loop runs for what he is doing (a blink, a glance). */
  private closedLook = { x: 0, y: 0 };
  private closedAwakeUntil = 0;
  private closedLife: number | null = null;
  /** The size the window was last folded to, so a new one is only sent on a change. */
  private collapsedTo = { w: 0, h: 0 };
  private countdown!: HTMLElement;
  private countdownAnimation: Animation | null = null;
  private compactPlan!: HTMLElement;
  private compactPlanDot!: HTMLElement;
  private compactPlanLabel!: HTMLElement;
  private wakeStrip!: HTMLElement;

  private header!: ViewHost;
  /** What the cards' buttons do, for answers given in Mochi's room. */
  private cardActions!: ViewActions;
  private views!: Map<IslandViewName, ViewHost>;
  private uploadCanvas!: UploadCanvas;
  /** The sessions listed on the drop card while a file is over it. */
  private sessionDrop!: SessionDropList;

  private width = new Tracked(NOTCH_W);
  private height = new Tracked(0);
  private radius = new Tracked(ROUNDED_CORNER);
  private botCx = new Spring(46);
  private botCy = new Spring(16);
  private botSize = new Spring(10);

  private engine = new BotEngine();
  private greeting = new Greeting();
  private greetingShown = false;
  private seasons = new SeasonCache();

  private frameRequest: number | null = null;
  private drawingFrame = false;
  private lastFrame = 0;
  private dirty = true;
  private readonly reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  private canvasPx = 0;
  private cssPaintedBot = false;
  /** The pixel ratio Mochi's bitmap was sized for: it changes with the monitor. */
  private canvasDpr = 0;

  // Rust starts the window at full size so the launch greeting has room.
  private collapsed = false;
  private collapseTimer: number | null = null;
  private wasInIsland = false;
  /** A reply is being typed in a card (WhatsApp): the island stays open. */
  private readonly openFlows = new Set<string>();
  /** Last shape handed to Rust for the click-through test. */
  private pushedRect = { x: -1, y: -1, w: -1, h: -1, pillRadius: null as number | null, roundAll: false };

  // Bot hover → love (IslandWindowController.botHoverIn)
  private botHovering = false;
  private botHoverTimer: number | null = null;
  private lastLoveTime = 0;
  private botHoverStart = { x: 0, y: 0 };

  private confusedRecovery: number | null = null;
  private prevViewBeforeConfused: IslandViewName = "overview";
  private lastSyncedView: IslandViewName | null = null;

  /** The launch greeting ended, or the island came out of hidden — two of the
   *  moments the Monday recap may open (see src/recap/recap.ts). */
  onGreetingDone: (() => void) | null = null;
  onWake: (() => void) | null = null;

  /** Where a press on Mochi started: moving past DRAG_THRESHOLD drags him out. */
  private botPress: { x: number; y: number } | null = null;

  /** The next reveal from hidden makes no peek (music starting, as on macOS). */
  private silentReveal = false;

  /** Drop sequence bookkeeping: last tick played, and whether the ✓ has fired. */
  private uploadTens = 0;
  private uploadDone = false;
  private dragLeaveTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.desktop = new DesktopLink({
      reveal: () => this.reveal(),
      wardrobeFromDesktop: () => this.wardrobeFromDesktop(),
      dizzyFromDesktop: () => this.handleDizzy(),
    });
    this.build();
    this.wireFsm();
    this.wireInput();
    this.engine.onDizzy = () => this.handleDizzy();
    this.greeting.onComplete = () => {
      this.fsm.greetComplete();
      this.onGreetingDone?.();
    };
    State.subscribe(() => {
      this.dirty = true;
      this.syncAmbientMotion();
      if (State.mode !== "expanded" || State.view !== "launch") this.openFlows.delete("launch");
      this.syncOpenProtection();
      this.syncCompactActivity();
      this.ensureRunning();
    });
  }

  /** The request has its answer: the card goes and the session carries on. */
  private closeApproval() {
    State.endApproval();
    if (State.pendingApproval) {
      const view = State.pendingApproval.questions ? "question" : "approval";
      this.setView(view);
      Sound.play(view);
      return;
    }
    this.setView(State.defaultView());
  }

  /**
   * A click under Mochi's room (hub/pages/room.ts): the card's own Deny, Allow
   * or Reply in terminal, for the request it was shown, and only while that
   * request is still the one waiting.
   */
  answerFromRoom(requestId: string, decision: "allow" | "deny" | "terminal") {
    if (State.pendingApproval?.requestId !== requestId || State.pendingApproval.questions) return;
    if (decision === "terminal") this.cardActions.answerInTerminal();
    else this.cardActions.decide(decision);
  }

  /**
   * Folds a card that is waiting for an answer down to the compact island,
   * without answering it (Mac #290). Nothing is decided: the request keeps
   * waiting, the island stays on screen, and opening it shows the card again.
   */
  foldApproval() {
    if (!State.pendingApproval || State.mode !== "expanded") return;
    this.syncOpenProtection();
    this.fsm.forcePetit();
  }

  // ── DOM ─────────────────────────────────────────────────────────────────────

  private build() {
    const actions: ViewActions = {
      setView: (v) => this.setView(v),
      compactMedia: () => this.currentMedia,
      showOverviewPanel: (panel) => {
        closePlanCard();
        this.setView("overview", panel);
      },
      setGameModeEnabled: (enabled) => this.setGameModeEnabled(enabled),
      cancelDrop: () => this.discardDrop(),
      collapse: () => this.collapse(),
      foldApproval: () => this.foldApproval(),
      setFocus: (id) => {
        Sound.play("blip");
        const req = State.openApprovalForPill(id);
        if (req) {
          this.alert(req.questions ? "question" : "approval", true);
          return;
        }
        State.setFocus(id);
        const task = State.focusTask;
        // Settings → General → Clicking an agent opens its window.
        if (State.settings.clickOpensWindow && task?.id === id && (task.sessionId || task.id === CLAUDE_DESKTOP_ID)) {
          openSessionWindow(task);
        }
      },
      openTerminal: () => openSessionWindow(State.focusTask),
      // The ↗ button — same targets as openAgentTarget() on macOS.
      openTarget: () => {
        const task = State.focusTask;
        if (!task) return;
        const urls: Record<string, string> = {
          integration_resend: "https://resend.com/emails",
          integration_vercel: "https://vercel.com/dashboard",
          integration_github: "https://github.com/pulls",
          integration_stripe: "https://dashboard.stripe.com/payments",
          integration_notion: "https://notion.so",
          integration_calcom: "https://app.cal.com/bookings",
        };
        if (task.id === CLAUDE_DESKTOP_ID) void Bridge.openClaudeDesktop();
        else if (task.id === "integration_claude" || task.sessionId) {
          void Bridge.openSession(task.sessionId ?? null, task.sessionCwd ?? null);
        } else if (task.id === "integration_n8n") void Bridge.openN8n();
        // WhatsApp Desktop at the open conversation; WhatsApp Web when it isn't installed.
        else if (task.id === "integration_whatsapp") void Bridge.whatsappOpenApp();
        else if (task.id === "integration_gitea") void Bridge.openGitea();
        else if (task.id === SPOTIFY_ID) void Bridge.spotifyOpen();
        else if (task.id === DISCORD_ID) void Bridge.discordOpen();
        else if (task.id === YANDEX_MUSIC_ID) void Bridge.yandexMusicOpen();
        else if (urls[task.id]) void Bridge.openUrl(urls[task.id]);
      },
      openUrl: (url) => {
        if (url) void Bridge.openUrl(url);
      },
      decide: (d) => {
        const req = State.pendingApproval;
        void Bridge.log(`decide ${d} req=${req?.requestId ?? "none"}`);
        if (!req) return;
        Sound.play(d === "deny" ? "blip" : "approve");
        void Bridge.approvalDecision(req.requestId, d);
        this.closeApproval();
      },
      answer: (answers) => {
        const req = State.pendingApproval;
        if (!req) return;
        Sound.play("approve");
        void Bridge.approvalAnswer(req.requestId, answers);
        this.closeApproval();
      },
      answerInTerminal: () => {
        const req = State.pendingApproval;
        if (!req) return;
        Sound.play("blip");
        void Bridge.approvalDecline(req.requestId);
        this.closeApproval();
      },
      toggleSound: () => {
        State.settings.soundEnabled = !State.settings.soundEnabled;
        Sound.setEnabled(State.settings.soundEnabled);
        void Bridge.saveSettings(State.settings);
        State.notify();
      },
      setVolume: (v) => {
        State.settings.soundVolume = v;
        Sound.setVolume(v);
        void Bridge.saveSettings(State.settings);
        State.notify();
      },
      setAutoClose: (s) => {
        State.settings.autoCloseInterval = s;
        this.fsm.homeToPetitDelay = s;
        void Bridge.saveSettings(State.settings);
        State.notify();
      },
      openSettingsWindow: () => void Bridge.openSettingsWindow(),
      blip: () => Sound.play("blip"),
      chooseOutfit: (selection) => {
        if (parseOutfit(State.settings.mochiOutfit) === selection) return;
        State.settings.mochiOutfit = selection;
        void Bridge.saveSettings(State.settings);
        Sound.play("pop");
        this.engine.triggerEmote("proud");
        State.notify();
      },
      previewOutfit: (outfit) => {
        State.wardrobePreview = outfit;
        State.notify();
      },
      keyboard: (on) => {
        // The chat and launch views manage the keyboard on their own.
        if (on) void Bridge.focusWindow(true);
        else if (!TYPING_VIEWS.has(State.view) && State.mode === "expanded") void Bridge.focusWindow(false);
      },
      launched: () => {
        Sound.play("send");
        this.engine.triggerEmote("happy");
        this.collapse();
      },
      holdOpen: (on, source = "launch") => {
        if (on && State.mode === "expanded" && (source !== "launch" || State.view === "launch")) this.openFlows.add(source);
        else this.openFlows.delete(source);
        if (source === "ponto") State.pontoCaptureActive = this.openFlows.has(source);
        this.syncOpenProtection();
      },
    };

    this.wakeStrip = h("div", { id: "wake-strip" });
    this.closedDot = h("span", { class: "dot" });
    this.closedText = h("span", { class: "text" });
    this.closedEl = h("div", { id: "island-closed" }, this.closedDot, this.closedText);
    this.botGlow = h("div", { id: "bot-glow" });
    this.botCanvas = h("canvas", { id: "bot-canvas" });
    this.cssBot = createCssMochi(CSS_BOT_SIZE);
    this.cssBot.id = "bot-css";
    this.cssBot.hidden = true;
    this.serviceBadgeSlot = h("span", { class: "main-service-badge", "aria-hidden": "true", hidden: true });
    this.greetingCanvas = h("canvas", { id: "greeting-canvas" });
    this.miniGrid = h("div", { id: "mini-grid" });
    this.clockText = h("span", { class: "text" });
    this.clockDetail = h("span", { class: "detail", hidden: true });
    this.musicIndicator = h("span", { class: "music-indicator", "aria-hidden": "true", hidden: true }, svg(ICONS.musicNote, 10));
    this.clockEl = h("div", { id: "island-clock" }, this.musicIndicator, this.clockText, this.clockDetail);
    this.sideStatus = h("span", { class: "island-side-status", role: "img", hidden: true });
    this.agendaAlert = h("button", {
      class: "agenda-alert-button", type: "button", hidden: true, title: tl("Open pending reminder"),
      onmousedown: (event) => event.stopPropagation(),
      onclick: (event) => { event.stopPropagation(); actions.showOverviewPanel("agenda"); },
    }, svg(ICONS.timer, 12));
    this.countdown = h("div", { id: "countdown" });
    this.compactPlanDot = h("i", { class: "compact-plan-dot" });
    this.compactPlanLabel = h("span", { class: "compact-plan-label" });
    this.compactPlan = h(
      "button",
      {
        id: "compact-plan",
        title: tl("Claude plan usage"),
        onmousedown: (e) => {
          e.stopPropagation();
        },
        onclick: (e) => {
          e.stopPropagation();
          const me = e as MouseEvent;
          if (me.button === 0) this.openClaudePlan();
        },
      },
      this.compactPlanDot,
      this.compactPlanLabel,
    );

    this.cardActions = actions;
    this.header = buildHeader(actions);
    this.views = buildViews(actions, () => this.animateGeometry(false));
    this.viewsEl = h("div", { id: "views" });
    for (const v of this.views.values()) this.viewsEl.append(v.el);
    this.contentEl = h("div", { id: "content" }, this.header.el, this.viewsEl);

    // The drop sequence draws the card, the bar and its own Mochi. It sits under
    // the header, which stays visible on top of it exactly as on macOS.
    this.uploadCanvas = new UploadCanvas({
      ask: () => {
        State.promptContext = State.droppedFile
          ? { kind: "file", name: State.droppedFile.name, path: State.droppedFile.path }
          : null;
        this.setView("prompt");
      },
      cancel: () => this.discardDrop(),
    });
    this.sessionDrop = buildSessionDropList();
    this.uploadCanvas.el.append(this.sessionDrop.el);

    this.clipEl = h(
      "div",
      { id: "island-clip" },
      this.greetingCanvas,
      this.uploadCanvas.el,
      this.contentEl,
    );
    this.islandEl = h(
      "div",
      { id: "island" },
      this.clipEl,
      this.botGlow,
      this.botCanvas,
      this.cssBot,
      this.headset,
      this.serviceBadgeSlot,
      this.miniGrid,
      this.compactPlan,
      this.clockEl,
      this.sideStatus,
      this.agendaAlert,
      this.closedEl,
      this.incomingCall.el,
      this.gameHud.el,
      this.countdown,
    );

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.greetingCanvas.width = Math.round(EXPANDED_W * dpr);
    this.greetingCanvas.height = Math.round(150 * dpr);
    this.greetingCanvas.style.width = `${EXPANDED_W}px`;
    this.greetingCanvas.style.height = "150px";

    this.root.append(this.wakeStrip, this.islandEl);
    this.applyGeometry();
  }

  // ── FSM ─────────────────────────────────────────────────────────────────────

  private wireFsm() {
    this.fsm.onHomeCollapseDeadline = () => this.syncCountdown();
    this.fsm.homeToPetitDelay = State.settings.autoCloseInterval;
    this.fsm.openOnHover = this.edge === "left" || State.settings.openOnHover;
    this.fsm.onTransition = (from, to) => {
      // The greeting is over, however it ended: back to his desktop spot.
      if (from === "coucou" && to !== "coucou") this.desktop.launch();
      switch (to) {
        case "hidden":
        case "clock":
          if (State.mode === "hidden") {
            this.updateClock();
            this.updateWindowCollapsed();
            this.animateGeometry(true);
          } else this.setMode("hidden");
          break;
        case "petit":
          if (from === "coucou") this.greeting.interrupt();
          else if (from === "hidden" && !this.silentReveal) Sound.play("peek");
          this.setMode("compact");
          if (from === "coucou") State.view = State.defaultView();
          if (!this.wasInIsland) this.fsm.mouseLeft();
          break;
        case "home": {
          const view = this.openingView();
          const media = from === "petit" && this.edge === "left" && !State.paused && !this.activeOpensPause &&
            (view === "overview" || view === "empty") ? this.playingMedia : null;
          if (media && "source" in media) {
            if (media.source.toLowerCase().includes("spotify") && State.tasks.some((task) => task.id === SPOTIFY_ID)) {
              State.setFocus(SPOTIFY_ID);
              this.expand("overview");
            } else {
              this.expand("overview", "media");
            }
          } else {
            this.expand(view);
          }
          if (!this.wasInIsland) this.fsm.mouseLeft();
          // Hooks may have been installed in a terminal since: the idle cards
          // say so on the next open, without polling while the island is shut.
          void refreshHookPills();
          break;
        }
        case "coucou":
          this.expand("greeting");
          this.greeting.start();
          break;
      }
      State.notify();
      if ((from === "hidden" || from === "clock") && (to === "petit" || to === "home" || to === "coucou")) {
        this.onWake?.();
      }
    };
  }

  launch() {
    if (this.reducedMotion?.matches) {
      this.fsm.forcePetit();
      this.desktop.launch();
      this.onGreetingDone?.();
      return;
    }
    this.fsm.launch();
  }

  // ── Mode / view ─────────────────────────────────────────────────────────────

  private setMode(mode: IslandMode) {
    const prev = State.mode;
    if (mode === prev) return;
    State.mode = mode;
    if (mode === "expanded") {
      this.clearNotificationPreview();
      Sound.play("open");
    }
    if (prev === "expanded") {
      Sound.play("close");
      State.manualPin = false;
      void Bridge.focusWindow(false);
      // Another pill's alert borrowed the front: the pill you had comes back (Mac).
      restoreAlertFocus();
    }
    if (mode !== "expanded") {
      State.overviewPanel = null;
      closePlanCard();
      this.engine.resetMorph();
      // Nothing can be seen of the sequence once the island is shut, and leaving
      // it running would keep the frame loop awake — the island must cost
      // nothing while hidden.
      UploadSeq.deactivate();
    }
    // Folding all the way: the closed island's width for what it will show.
    if (mode === "hidden" || this.gameHudVisible) this.updateClosed();
    else this.closedEl.classList.remove("on");
    this.scheduleClosedLife();
    this.updateWindowCollapsed();
    this.animateGeometry(modeOrder(mode) < modeOrder(prev));
    State.notify();
  }

  /** True while the drop sequence owns the island body. */
  private get uploadActive(): boolean {
    return State.mode === "expanded" && UploadSeq.isActive && UPLOAD_VIEWS.has(State.view);
  }

  /** Navigating out of the drop flow ends the sequence, as on macOS. */
  private stopSequenceIfLeaving(view: IslandViewName) {
    if (UploadSeq.isActive && !UPLOAD_VIEWS.has(view)) UploadSeq.deactivate();
  }

  /** Click on compact plan gauge: opens the Claude plan card on the overview. */
  openClaudePlan() {
    Sound.resume();
    State.lastActivity = performance.now();
    this.fsm.userInteracted();
    State.planDetailIsCodex = false;
    State.showingPlanDetail = true;
    this.fsm.forceHome();
    this.expand("overview");
    State.notify();
  }

  expand(view: IslandViewName, panel: OverviewPanel | null = null) {
    if (panel) closePlanCard();
    State.overviewPanel = panel;
    this.stopSequenceIfLeaving(view);
    if (view !== "overview") closePlanCard();
    State.view = view;
    if (State.mode !== "expanded") this.setMode("expanded");
    else this.animateGeometry(false);
    State.lastActivity = performance.now();
    State.notify();
  }

  setView(view: IslandViewName, panel: OverviewPanel | null = null) {
    this.stopSequenceIfLeaving(view);
    if (view !== "overview") closePlanCard();
    if (State.mode !== "expanded") {
      this.fsm.forceHome();
      State.overviewPanel = panel;
      State.view = view;
      this.animateGeometry(false);
      State.notify();
      return;
    }
    const previousHeight = this.targetSize().h;
    State.overviewPanel = panel;
    State.view = view;
    State.lastActivity = performance.now();
    if (State.os === "windows") this.fsm.userInteracted();
    this.animateGeometry(this.targetSize().h < previousHeight);
    State.notify();
  }

  collapse() {
    if (State.gameMode.enabled) {
      this.fsm.forceHidden();
      return;
    }
    // A waiting card is only ever folded, never dropped by a close.
    if (State.pendingApproval) {
      this.foldApproval();
      return;
    }
    State.manualPin = false;
    this.syncOpenProtection();
    // Drive the state machine rather than the mode: setting the mode behind its
    // back left it thinking the island was still open, and a click on the compact
    // island then did nothing — the island could never be reopened.
    this.fsm.forcePetit();
  }

  /** Alert from the hook server: open on this view. Pinned alerts never auto-close. */
  alert(view: IslandViewName, requested = false) {
    if (!requested && (this.gameHudVisible || State.pontoCaptureActive)) return;
    this.syncOpenProtection();
    this.fsm.forceHome();
    this.expand(view);
  }

  /** A new Coucou waits and Mochi has nothing else to say (he is blue). */
  private updateHintOn(): boolean {
    return !State.paused && !this.activeServiceMochi &&
      showsUpdateHint(Updates.waiting(), State.effectiveState, State.pendingApproval != null);
  }

  /**
   * What a click or a hover opens on: while Mochi is blue, the new version
   * ("Coucou X is out", Update now); otherwise the usual view. A waiting
   * permission or question always comes first.
   */
  private openingView(): IslandViewName {
    return this.updateHintOn() ? "update" : State.defaultView();
  }

  reveal() {
    if (this.gameHudVisible) return;
    this.fsm.reveal();
  }

  async setGameModeEnabled(enabled: boolean) {
    this.applyGameMode(await Bridge.gameModeSetEnabled(enabled));
  }

  applyGameMode(next: GameModeSnapshot) {
    const previous = State.gameMode;
    if (next.revision < previous.revision ||
        (next.revision === previous.revision && next.sample <= previous.sample)) return;
    State.gameMode = next;
    if (next.enabled !== previous.enabled) {
      if (next.enabled && !State.paused) this.fsm.forceHidden();
      this.updateClock();
      this.updateWindowCollapsed();
      this.scheduleClosedLife();
      this.animateGeometry(!next.enabled);
      State.notify();
    } else if (this.gameHudVisible) {
      this.gameHud.syncMetrics();
    } else if (State.visibleOverviewPanel === "game") {
      this.views.get("overview")?.syncGameMetrics?.();
    }
  }

  private get gameHudVisible() {
    return State.os === "windows" && State.gameMode.enabled && State.mode !== "expanded" && !State.paused;
  }

  private get opensRingVisible() {
    return State.os === "windows" && State.settings.opensEnabled && !State.paused &&
      State.mode !== "expanded" && !this.gameHudVisible && OpensCalls.call?.phase === "ringing";
  }

  private get headsetVisible() {
    return this.opensRingVisible || (State.visibleOverviewPanel === "opens" && !State.paused &&
      OpensCalls.call !== null && !State.mochiOnDesktop);
  }

  showNotificationPreview(source: NotificationSource, sender: string, preview: string) {
    if (State.mode === "expanded" || State.paused || State.muteGameNotifications ||
        !State.settings.activeIntegrations.includes(source)) return;
    const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();
    const name = singleLine(sender) || (source === DISCORD_ID ? "Discord" : "WhatsApp");
    const body = singleLine(preview);
    const style = this.closedStyle;
    if (!this.gameHudVisible && State.mode === "hidden" &&
        (this.fsm.state === "clock" || style === "mochi" || style === "empty" || style === "hidden")) {
      this.revealSilently();
    }
    if (this.notificationPreviewTimer !== null) window.clearTimeout(this.notificationPreviewTimer);
    this.notificationPreview = { source, text: body ? `${name}: ${body}` : name };
    this.notificationPreviewTimer = window.setTimeout(() => {
      this.clearNotificationPreview();
      this.updateClock();
    }, 5_000);
    this.updateClock();
  }

  dismissNotificationPreview(source: NotificationSource) {
    if (this.notificationPreview?.source !== source) return;
    this.clearNotificationPreview();
    this.updateClock();
  }

  private clearNotificationPreview() {
    if (this.notificationPreviewTimer != null) window.clearTimeout(this.notificationPreviewTimer);
    if (this.notificationPreview && this.clockText.textContent === this.notificationPreview.text) {
      this.clockText.textContent = "";
    }
    this.notificationPreviewTimer = null;
    this.notificationPreview = null;
  }

  /** Music started playing: the compact island, without the peek sound (musicReveal). */
  revealSilently() {
    if (this.gameHudVisible) return;
    this.silentReveal = true;
    this.fsm.reveal();
    this.silentReveal = false;
  }

  /** Right-click on Mochi: wardrobe open ↔ back to the usual view. */
  toggleWardrobe() {
    if (State.paused || State.mode === "hidden") return;
    // The greeting and the drop sequence draw a Mochi of their own.
    if (State.mode === "expanded" && (State.view === "greeting" || this.uploadActive)) return;
    if (State.mode === "expanded" && State.view === "wardrobe") this.setView(State.defaultView());
    else this.setView("wardrobe");
  }

  /**
   * Right-click on the desktop Mochi (macOS openWardrobeFromDesktop): opens the
   * wardrobe from any state, or goes back if it is already open.
   */
  wardrobeFromDesktop() {
    this.wardrobeAnywhere();
  }

  /**
   * The wardrobe from any state — compact or hidden island included — or back
   * to the usual view if it is already open. The desktop Mochi's right-click
   * and the wardrobe shortcut (`open-wardrobe`) both land here.
   */
  wardrobeAnywhere() {
    if (State.mode === "expanded" && State.view === "wardrobe") {
      this.setView(State.defaultView());
      return;
    }
    if (State.paused) return;
    this.alert("wardrobe");
  }

  /** An alert stopped waiting for an answer: let the island auto-close again. */
  dropPin() {
    this.syncOpenProtection();
  }

  private syncOpenProtection() {
    this.fsm.setOpenProtection(State.manualPin, State.pendingApproval !== null || this.openFlows.size > 0);
  }

  // ── Keyboard shortcuts (island/shortcuts.ts) ────────────────────────────────

  emote(name: BotEmoteName) {
    this.engine.triggerEmote(name);
    this.ensureRunning();
  }

  /** Ctrl+P: keep the open island from folding away, or let it fold again. */
  setPinned(on: boolean) {
    State.manualPin = on;
    this.syncOpenProtection();
    State.notify();
  }

  /** No click comes with a keyboard shortcut, so the island takes the keyboard outright. */
  grabKeyboard() {
    if (State.os === "windows") void Bridge.focusWindow(true);
    else void Bridge.grabKeyboard();
  }

  /** The desktop shortcut needs a desktop Mochi: none on GNOME's Wayland. */
  canLeaveIsland(): boolean {
    return this.desktop.supported;
  }

  /** The desktop shortcut (macOS DesktopMochiController.flyOutOrHome). */
  flyOutOrHome() {
    // The greeting and the drop sequence draw a Mochi of their own: he stays
    // for them, as he does for a drag (canDragOut).
    const busy = State.mode === "expanded" && (State.view === "greeting" || this.uploadActive);
    if (busy && !State.mochiOnDesktop) return;
    this.desktop.flyOutOrHome();
  }

  /** Ctrl+O / Ctrl+E go to the view on screen. */
  viewCommand(command: ViewCommand) {
    this.views.get(State.view)?.command?.(command);
  }

  // ── File drop ───────────────────────────────────────────────────────────────

  private onDragDrop(e: DragDropPayload) {
    if (e.type !== "over") void Bridge.log(`drag ${e.type} ${e.paths?.length ?? 0} file(s)`);
    if (State.paused) return;
    if (this.dragLeaveTimer != null && e.type !== "leave") {
      window.clearTimeout(this.dragLeaveTimer);
      this.dragLeaveTimer = null;
    }
    // Tauri's own drag events say where the pointer is (Linux, where the page
    // hears no mouse during a drag); Windows has the cursor poll (onCursor).
    if (e.position && e.type !== "leave") {
      const dpr = window.devicePixelRatio || 1;
      const rect = this.islandRect();
      this.updateDropTarget(e.position.x / dpr - rect.x, e.position.y / dpr - rect.y);
    }
    switch (e.type) {
      case "enter":
      case "over": {
        if (State.fileDragOver) return;
        State.fileDragOver = true;
        this.engine.animateMorph(1);
        // enterZone must run before the island expands, so the sequence is
        // already active by the time the view becomes `upload`.
        UploadSeq.enterZone(State.mouseInIsland.x, State.mouseInIsland.y);
        this.alert("upload");
        break;
      }
      case "leave": {
        State.dropSessionTarget = null;
        if (!State.fileDragOver) return;
        State.fileDragOver = false;
        this.engine.animateMorph(0);
        // The island stays open briefly for recovery, but auto-exits upload mode
        // if the drop occurred outside or the drag was aborted.
        UploadSeq.exitZone();
        State.notify();
        if (this.dragLeaveTimer != null) window.clearTimeout(this.dragLeaveTimer);
        this.dragLeaveTimer = window.setTimeout(() => {
          this.dragLeaveTimer = null;
          if (!State.fileDragOver && State.view === "upload") {
            this.engine.animateMorph(0);
            this.setView(State.defaultView());
            if (!this.wasInIsland) {
              this.fsm.mouseLeft();
            }
          }
        }, 800);
        break;
      }
      case "drop": {
        State.fileDragOver = false;
        // Let go over one of the sessions on the drop card: into its prompt.
        const target = State.dropSessionTarget;
        State.dropSessionTarget = null;
        if (target && e.paths?.length) {
          this.dropIntoSession(target, e.paths);
          return;
        }
        const path = e.paths?.[0];
        if (!path) {
          this.engine.animateMorph(0);
          this.setView(State.defaultView());
          return;
        }
        this.swallow(path);
        break;
      }
    }
  }

  /** The session pill under the pointer on the drop card (island points), if any. */
  private updateDropTarget(x: number, y: number) {
    const targets = State.view === "upload" && State.fileDragOver && !UploadSeq.dropped ? dropTargets(State.tasks) : [];
    const i = targets.length > 0 ? dropTargetAt(x, y, targets.length) : null;
    State.dropSessionTarget = i == null ? null : targets[i].id;
  }

  /**
   * A file let go over a session on the drop card (SessionDrop.send): the
   * island folds, Rust brings the session's window forward and pastes the
   * paths there. When it can only copy them, a note says so.
   */
  private dropIntoSession(taskId: string, paths: string[]) {
    const task = State.tasks.find((x) => x.id === taskId);
    UploadSeq.deactivate();
    this.engine.animateMorph(0);
    this.setView(State.defaultView());
    this.collapse();
    if (!task?.sessionId) return;
    void Bridge.log(`drop: ${paths.length} file(s) into ${task.name}`);
    void Bridge.dropIntoSession(task.sessionId, task.sessionCwd ?? null, paths).then((outcome) => {
      if (outcome === "pasted") {
        Sound.play("send");
        this.engine.triggerEmote("happy");
        return;
      }
      Sound.play("error");
      if (outcome !== "copied") return;
      State.noteMessage = t("Copied: paste it into the session's terminal.");
      this.alert("note");
      window.setTimeout(() => {
        if (State.mode === "expanded" && State.view === "note") this.collapse();
      }, 4000);
    });
  }

  /**
   * Mochi eats the file. Nothing here waits on the file system: the copy into
   * the inbox runs in the background and swaps the path in when it lands, so a
   * slow disk can never stall the animation — same as FileDropHandler on macOS.
   */
  private swallow(path: string) {
    const name = path.split(/[\\/]/).pop() || "file";
    State.droppedFile = { name, path };
    State.promptContext = { kind: "file", name, path };
    State.chatHistory = [];
    void Bridge.chatReset();

    UploadSeq.performDrop(State.uploadDuration);
    this.uploadTens = 0;
    this.uploadDone = false;

    this.engine.gulp();
    Sound.play("approve");
    this.engine.triggerEmote("happy");
    this.engine.animateMorph(0);

    State.uploadProgress = 0;
    this.setView("uploading");
    this.ensureRunning();

    void Bridge.ingestFile(path)
      .then((file) => {
        // Cancelled (or replaced by another drop) while the copy was running.
        if (State.droppedFile?.path !== path) return;
        State.droppedFile = { name: file.name, path: file.path };
        State.promptContext = { kind: "file", name: file.name, path: file.path };
        State.notify();
      })
      .catch((err) => {
        if (State.droppedFile?.path !== path) return;
        UploadSeq.deactivate();
        State.noteMessage = String(err).replace(/^Error:\s*/, "");
        this.engine.animateMorph(0);
        this.setView("note");
        Sound.play("error");
        window.setTimeout(() => {
          // Only the note still on screen: setView would reopen a folded island
          // and replace a view the user opened since.
          if (State.mode === "expanded" && State.view === "note") this.setView(State.defaultView());
        }, 2400);
      });
  }

  /** "Cancel" on the dropped file: forget it, so the chat does not pick it up. */
  private discardDrop() {
    State.droppedFile = null;
    State.promptContext = null;
    this.setView(State.defaultView());
  }

  /**
   * Sounds and view changes hung off the canvas timeline: a `tick` every 10 %,
   * the ✓ chime when the bar completes, then `choose` once Mochi has grown back.
   */
  private stepSequence() {
    const since = UploadSeq.sinceDrop();
    if (since == null) return;
    const dur = State.uploadDuration;
    const p = Math.max(0, Math.min(1, (since - PRE_PROGRESS) / dur));

    // The bar and the percentage follow the same eased curve as Mochi.
    State.uploadProgress = uploadProgressCurve(p);
    if (State.view === "uploading") this.views.get("uploading")?.sync();

    const tens = Math.floor(p * 10);
    if (tens > this.uploadTens && tens < 10) {
      this.uploadTens = tens;
      Sound.play("tick");
    }

    if (!this.uploadDone && since >= PRE_PROGRESS + dur) {
      this.uploadDone = true;
      Sound.play("approve");
      this.engine.triggerEmote("happy");
    }
    // The extra second is the grow-back, after which the choose card is up.
    if (since >= PRE_PROGRESS + dur + 1 && State.view === "uploading") {
      this.setView("choose");
    }
  }

  // ── Geometry ────────────────────────────────────────────────────────────────

  /** The closed island stays on screen (anything but "hidden"). */
  private get closedShows(): boolean {
    return this.opensRingVisible || this.closedStyle !== "hidden";
  }

  private get closedStyle() {
    if (State.os === "windows") return this.fsm.state === "clock" ? "time" : "hidden";
    return closedIsland(State.settings.closedIsland);
  }

  private get edge(): IslandEdge {
    return State.os === "windows" && State.settings.islandEdge === "left" ? "left" : "top";
  }

  private get taigaVisible(): boolean {
    return State.os === "windows" && State.mode === "expanded" && State.view === "overview" &&
      State.visibleOverviewPanel === "taiga" && !planCardOpen();
  }

  private get viewport() {
    return { w: window.innerWidth || PANEL_W, h: window.innerHeight || PANEL_H };
  }

  private closedSize() {
    if (this.gameHudVisible) return { w: this.closedW, h: GAME_HUD_HEIGHT };
    if (this.opensRingVisible) return { w: 280, h: State.mode === "compact" ? 32 : CLOSED_H };
    if (this.edge === "left") return { w: SIDE_BUBBLE_SIZE, h: SIDE_CLOCK_H };
    return { w: this.closedW, h: CLOSED_H };
  }

  private get compactSideBubble() {
    return this.edge === "left" && State.mode === "compact" && !this.opensRingVisible && !this.gameHudVisible;
  }

  private targetSize(): { w: number; h: number; r: number } {
    if (this.gameHudVisible || (State.mode === "hidden" && this.closedShows) ||
        (this.edge === "left" && this.opensRingVisible)) {
      return { ...this.closedSize(), r: 10 };
    }
    let { w, h } = islandSize(State.mode, State.view, State.chatHistory.length, this.edge, this.taigaVisible,
      IS_TAURI ? this.viewport : undefined);
    // The clock and the plan pill side by side need more room than the compact
    // island has: it widens by the pill, or the pill sits on the time.
    if (State.os !== "windows" && State.mode === "compact" && State.settings.showClock && claudeCompactPillVisible()) {
      w += COMPACT_PLAN_ROOM;
    }
    if (State.mode === "expanded" && State.view === "question" && State.pendingApproval?.questions) {
      h = QUESTION_PICKER_H;
    }
    const r = this.compactSideBubble ? SIDE_BUBBLE_SIZE / 2 : State.mode === "expanded" ? EXPANDED_CORNER : ROUNDED_CORNER;
    return { w, h, r };
  }

  private animateGeometry(shrinking: boolean) {
    const { w, h, r } = this.targetSize();
    if (State.os === "windows" && State.mode === "expanded") {
      // Lay out the card once at its destination size. The changing window clips it as it opens.
      this.contentEl.dataset.fixed = "";
      this.contentEl.style.width = `${w}px`;
      this.contentEl.style.height = `${h}px`;
    }
    if (this.reducedMotion?.matches) {
      this.width.jump(w);
      this.height.jump(h);
      this.radius.jump(r);
    } else if (shrinking) {
      this.width.curveTowards(w);
      this.height.curveTowards(h);
      this.radius.curveTowards(r);
    } else {
      this.width.springTo(w);
      this.height.springTo(h);
      this.radius.springTo(r);
    }
    this.updateNativeSize();
    this.ensureRunning();
  }

  private updateNativeSize() {
    if (this.collapsed) return;
    const animating = this.width.animating || this.height.animating;
    const taiga = this.taigaVisible;
    // Hold the extra native space until the island finishes folding into it.
    if (this.taigaWindow && !taiga && animating) return;
    const compactSide = this.compactSideBubble && !animating;
    if (taiga === this.taigaWindow && compactSide === this.sideWindowCompact) return;
    this.taigaWindow = taiga;
    this.sideWindowCompact = compactSide;
    const sideSize = compactSide ? SIDE_BUBBLE_SIZE : undefined;
    this.resizeNativeWindow(false, sideSize, sideSize, taiga);
  }

  private resizeNativeWindow(...size: [boolean, number?, number?, boolean?]) {
    // An older resize must finish before a click or hover can submit a new one.
    this.pendingNativeSize = size;
    if (this.nativeSizing) return;
    this.nativeSizing = true;
    void (async () => {
      try {
        while (this.pendingNativeSize) {
          const next = this.pendingNativeSize;
          this.pendingNativeSize = null;
          await Bridge.setCollapsed(...next);
        }
      } finally {
        this.nativeSizing = false;
      }
    })();
  }

  private applyGeometry() {
    const { x, y, w, h } = this.islandRect();
    const r = this.radius.value;
    const inset = this.contentTop();
    const edge = this.edge;
    if (this.islandEl.dataset.edge !== edge) this.islandEl.dataset.edge = edge;
    if (this.islandEl.dataset.mode !== State.mode) this.islandEl.dataset.mode = State.mode;
    const taiga = String(this.taigaVisible);
    if (this.islandEl.dataset.taiga !== taiga) this.islandEl.dataset.taiga = taiga;
    if (this.wakeStrip.dataset.edge !== edge) this.wakeStrip.dataset.edge = edge;
    const painted = this.paintedGeometry;
    const bubble = this.compactSideBubble;
    if (painted.w !== w || painted.h !== h || painted.radius !== r || painted.inset !== inset || painted.edge !== edge || painted.bubble !== bubble) {
      this.paintedGeometry = { w, h, radius: r, inset, edge, bubble };
      if (painted.w !== w) this.islandEl.style.width = `${w}px`;
      if (painted.h !== h || painted.inset !== inset) this.islandEl.style.height = `${h + inset}px`;
      if (painted.inset !== inset) this.islandEl.style.borderTop = inset > 0 ? `${inset}px solid #000` : "";
      if (painted.radius !== r || painted.edge !== edge || painted.bubble !== bubble) {
        this.islandEl.style.borderRadius = bubble ? `${r}px` : edge === "left" ? `0 ${r}px ${r}px 0` : `0 0 ${r}px ${r}px`;
      }
      if (painted.h !== h) {
        if (State.os !== "windows") this.miniGrid.style.top = `${h / 2 - 14.5}px`;
        this.clockEl.style.height = `${h}px`;
      }
    }

    const rect = { x, y: y - inset, w, h: h + inset };
    const p = this.pushedRect;
    const pillRadius = State.os === "windows" && State.mode !== "expanded"
      ? Math.round(this.radius.value * 2) / 2 : null;
    if (p.pillRadius !== pillRadius || p.roundAll !== bubble || Math.abs(p.x - rect.x) > 0.5 || Math.abs(p.y - rect.y) > 0.5 ||
        Math.abs(p.w - rect.w) > 0.5 || Math.abs(p.h - rect.h) > 0.5) {
      this.pushedRect = { ...rect, pillRadius, roundAll: bubble };
      void Bridge.setIslandRect(rect.x, rect.y, rect.w, rect.h, pillRadius, bubble);
    }
  }

  /** Island rect in window coordinates, excluding GNOME's top panel. */
  private islandRect(): { x: number; y: number; w: number; h: number } {
    const viewport = this.viewport;
    const bounded = IS_TAURI && this.taigaVisible;
    const w = Math.max(0, bounded ? Math.min(this.width.value, viewport.w) : this.width.value);
    const h = Math.max(0, bounded ? Math.min(this.height.value, viewport.h) : this.height.value);
    const { x, y } = islandOrigin(this.edge, { w, h }, viewport);
    return { x, y: y + this.contentTop(), w, h };
  }

  /** GNOME's top panel height (see setTopPanel). */
  private topPanel = 0;

  setTopPanel(px: number) {
    this.topPanel = Number.isFinite(px) && px > 0 ? px : 0;
  }

  /** Where the island's content starts: below the panel only while open. */
  private contentTop(): number {
    return State.mode === "expanded" ? this.topPanel : 0;
  }

  // ── Window collapse (hidden → tiny wake strip, zero polling) ────────────────

  private updateWindowCollapsed() {
    if (this.collapseTimer != null) {
      window.clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
    }
    if (this.gameHudVisible) {
      this.collapsed = true;
      this.sendCollapsedSize();
    } else if (State.mode === "hidden") {
      // Let the island finish folding, then shrink the window to it — to the
      // closed island, or to the wake strip when that shows nothing: from
      // there nothing polls the cursor at all.
      this.collapseTimer = window.setTimeout(() => {
        this.collapseTimer = null;
        if (State.mode !== "hidden") return;
        this.collapsed = true;
        this.sendCollapsedSize(true);
      }, 420);
    } else if (this.collapsed) {
      // Grow the window back before the island animates open.
      this.collapsed = false;
      this.collapsedTo = { w: 0, h: 0 };
      this.taigaWindow = this.taigaVisible;
      this.resizeNativeWindow(false, undefined, undefined, this.taigaWindow);
    }
  }

  /**
   * Mochi in the closed island now and then blinks or glances around, as he
   * does on a Mac without a notch: a few frames every few seconds, the loop
   * asleep in between. Nothing runs for the other closed islands.
   */
  private scheduleClosedLife() {
    if (this.closedLife != null) window.clearTimeout(this.closedLife);
    this.closedLife = null;
    if (document.hidden || this.reducedMotion?.matches || State.paused || this.gameHudVisible || State.mode !== "hidden" ||
        this.closedStyle !== "mochi") {
      this.closedLook = { x: 0, y: 0 };
      return;
    }
    this.closedLife = window.setTimeout(() => {
      this.closedLife = null;
      if (document.hidden || State.mode !== "hidden" || State.paused) return;
      if (Math.random() < 0.55) {
        this.engine.blink();
      } else {
        this.closedLook = { x: (Math.random() * 2 - 1) * 0.8, y: (Math.random() * 2 - 1) * 0.3 };
      }
      this.closedAwakeUntil = performance.now() + 700;
      this.ensureRunning();
      this.scheduleClosedLife();
    }, 2500 + Math.random() * 3500);
  }

  /** The pointer is on the folded window (Rust's `closed-hover`): the island wakes. */
  wakeFromClosed() {
    if (State.mode !== "hidden" || State.paused || this.gameHudVisible || this.opensRingVisible) return;
    Sound.resume();
    this.wasInIsland = true;
    this.fsm.mouseEntered();
  }

  /** Tells Rust the folded window's size: the closed island's, or none (the strip). */
  private sendCollapsedSize(force = false) {
    const size = this.gameHudVisible || this.closedShows ? this.closedSize() : { w: 0, h: 0 };
    if (!force && size.w === this.collapsedTo.w && size.h === this.collapsedTo.h) return;
    this.collapsedTo = size;
    this.taigaWindow = false;
    this.sideWindowCompact = false;
    if (size.w > 0) this.resizeNativeWindow(true, size.w, size.h);
    else this.resizeNativeWindow(true);
  }

  /**
   * What the closed island shows, redrawn when it changes (the minute, the
   * song, the plan): a new width animates the island and, once folded,
   * resizes the window to it.
   */
  private updateClosed() {
    const game = this.gameHudVisible;
    const incoming = this.opensRingVisible;
    const sideCallVisible = this.edge === "left" && State.mode === "compact" && incoming;
    if (sideCallVisible !== this.sideCallVisible) {
      this.sideCallVisible = sideCallVisible;
      if (State.mode === "compact") this.animateGeometry(!sideCallVisible);
    }
    this.incomingCall.sync(incoming);
    if (incoming) {
      this.gameHud.sync(false, "");
      this.islandEl.classList.remove("game-hud-open");
      this.closedEl.classList.remove("on");
      this.closedKey = "opens-incoming";
      this.setClosedWidth(280);
      return;
    }
    const preview = game && !State.muteGameNotifications ? this.notificationPreview?.text ?? "" : "";
    this.gameHud.sync(game, preview);
    this.islandEl.classList.toggle("game-hud-open", game);
    if (game) {
      this.closedEl.classList.remove("on");
      this.closedKey = "game";
      this.setClosedWidth(GAME_HUD_WIDTH + (preview ? 176 : 0));
      return;
    }
    const style = this.closedStyle;
    const shown = State.mode === "hidden" && this.closedShows;
    if (shown && this.notificationPreview && style !== "mochi" && style !== "empty") {
      // Reuse the clock's width during the preview and remeasure when it returns.
      if (this.closedKey !== "notification") {
        this.closedKey = "notification";
        this.closedEl.classList.add("on");
        this.closedEl.classList.remove("note");
        this.closedDot.style.display = "none";
      }
      const { text } = this.notificationPreview;
      if (this.closedText.textContent !== text) this.closedText.textContent = text;
      return;
    }
    const track = Spotify.state.track;
    const content: ClosedContent | null = State.mode === "hidden" || this.collapsed
      ? closedContent(style, {
        now: new Date(),
        locale: this.fsm.state === "clock" ? "pt-BR-u-hc-h23" : language(),
        planUsage: State.planUsage,
        music: State.spotifyPlaying && track ? { title: track.title, artist: track.artist } : null,
      })
      : null;
    const key = content ? `${style}|${content.text}|${content.dot ?? ""}|${content.note}` : style;
    const on = shown && content !== null;
    if (this.closedEl.classList.contains("on") !== on) this.closedEl.classList.toggle("on", on);
    if (key === this.closedKey) return;
    this.closedKey = key;
    this.closedText.textContent = content?.text ?? "";
    this.closedEl.classList.toggle("note", content?.note === true);
    this.closedDot.style.display = content?.dot ? "" : "none";
    if (content?.dot) this.closedDot.style.background = content.dot;
    // Measured as drawn: the font and the language decide the width.
    const extras = (content?.dot ? 12 : 0) + (content?.note ? 16 : 0);
    this.setClosedWidth(closedWidth(content ? this.closedText.scrollWidth : 0, extras));
  }

  private setClosedWidth(w: number) {
    if (w !== this.closedW) {
      this.closedW = w;
      if (State.mode === "hidden" || this.gameHudVisible) {
        this.animateGeometry(w < this.width.value);
        if (this.collapsed) this.sendCollapsedSize();
      }
    }
  }

  // ── Input ───────────────────────────────────────────────────────────────────

  private wireInput() {
    // Folded, the window is only the closed island (or the wake strip): the
    // pointer coming onto it is all there is to hear, and it wakes the island.
    const wake = () => this.wakeFromClosed();
    this.wakeStrip.addEventListener("mouseenter", wake);
    this.root.addEventListener("mouseover", () => {
      if (this.collapsed) wake();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.frameRequest !== null) {
        cancelAnimationFrame(this.frameRequest);
        this.frameRequest = null;
        Sound.idle();
      }
      this.updateClock();
      this.syncAmbientMotion();
      this.syncCountdown();
      this.scheduleClosedLife();
      if (!document.hidden) this.ensureRunning();
    });
    this.reducedMotion?.addEventListener("change", () => {
      this.syncAmbientMotion();
      this.syncCountdown();
      this.scheduleClosedLife();
      if (this.reducedMotion?.matches && this.fsm.state === "coucou") this.fsm.forcePetit();
      this.animateGeometry(false);
    });
    this.syncAmbientMotion();
    window.addEventListener("resize", () => {
      if (this.taigaVisible) this.animateGeometry(false);
      else this.ensureRunning();
    });

    this.islandEl.addEventListener("mousedown", (e) => {
      Sound.resume();
      if (e.target instanceof Element && e.target.closest(".opens-incoming-compact button")) return;
      if (this.opensRingVisible && e.button === 0) {
        // The click arrived inside the closed window before the expanded hit-test resumes.
        this.wasInIsland = true;
        this.setView("overview", "opens");
        return;
      }
      State.lastActivity = performance.now();
      // A click makes a hover-opened island an ordinary open one.
      this.fsm.userInteracted();
      // A press on Mochi may become a drag out to the desktop.
      if (e.button === 0 && this.isBotHit(e.clientX, e.clientY)) {
        this.botPress = { x: e.clientX, y: e.clientY };
      }
      // Right-click on Mochi opens the wardrobe, and closes it again.
      if (e.button === 2 && this.isBotHit(e.clientX, e.clientY)) {
        this.cancelBotHover();
        this.toggleWardrobe();
        return;
      }
      if (State.mode !== "expanded") {
        this.fsm.click();
        return;
      }
      if (this.isBotHit(e.clientX, e.clientY)) {
        this.cancelBotHover();
        this.engine.slap();
        this.ensureRunning();
      }
    });

    // No browser menu over Mochi: his right-click is the wardrobe. Everywhere
    // else (the chat field) the webview keeps its own menu.
    this.islandEl.addEventListener("contextmenu", (e) => {
      if (this.isBotHit(e.clientX, e.clientY)) e.preventDefault();
    });

    // Dragging Mochi out of the island puts him on the desktop.
    window.addEventListener("mousemove", (e) => {
      if (this.desktop.carrying) {
        this.desktop.carry(e.clientX, e.clientY);
        return;
      }
      const press = this.botPress;
      if (!press) return;
      if (!(e.buttons & 1)) {
        this.botPress = null;
        return;
      }
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= DRAG_THRESHOLD) return;
      this.botPress = null;
      if (!this.canDragOut()) return;
      this.cancelBotHover();
      this.desktop.pickUp(e.clientX, e.clientY);
    });
    window.addEventListener("mouseup", (e) => {
      this.botPress = null;
      if (this.desktop.carrying) this.desktop.carryEnd(e.clientX, e.clientY);
    });

    // Only keys typed into the island itself land here, never Escape typed in
    // a terminal — so it may fold a waiting card away, as Escape in the notch
    // does on macOS.
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && State.mode === "expanded") {
        if (State.pendingApproval) this.foldApproval();
        else if (!State.isPinned) this.collapse();
      }
      State.lastActivity = performance.now();
    });

    void onDragDrop((e) => this.onDragDrop(e));

    // Outside Tauri (plain browser) drive the cursor from DOM events so the
    // island can be inspected with `npm run dev`.
    if (!IS_TAURI) this.followPageCursor();
  }

  /**
   * Takes the cursor from the page's own mouse events instead of Rust's poll.
   * Used where the OS has no global cursor position (Wayland): the events only
   * fire while the pointer is over the island, so leaving the window is
   * reported as a cursor far away, which is what the poll would have said.
   */
  followPageCursor() {
    if (this.followsPageCursor) return;
    this.followsPageCursor = true;
    window.addEventListener("mousemove", (e) => this.onCursor(e.clientX, e.clientY));
    window.addEventListener("mouseout", (e) => {
      if (e.relatedTarget == null) this.onCursor(-10_000, -10_000);
    });
  }
  private followsPageCursor = false;

  /**
   * Pointer on/off the island as the compositor sees it (Linux only). Null
   * until the first report, so a platform that never sends it is not gated.
   */
  private pointerInside: boolean | null = null;

  setPointerInside(inside: boolean) {
    this.pointerInside = inside;
  }

  /**
   * The pointer anywhere on screen (Linux on X11). Once it is known, it is the
   * only source: over GNOME's top panel the page hears no mouse events at all,
   * and the pointer watch's "left" would close an island the pointer is still on.
   */
  onGlobalCursor(x: number, y: number) {
    if (State.os === "windows") return;
    this.globalCursor = true;
    this.followUntil = performance.now() + 600;
    this.onCursor(x, y, true);
    if (State.mode !== "hidden" || this.closedStyle === "mochi") this.ensureRunning();
  }

  /** The cursor is known anywhere on screen: the closed Mochi follows it too. */
  private globalCursor = false;
  private followUntil = 0;

  /** Cursor in window-logical coordinates. */
  onCursor(x: number, y: number, global = false) {
    if (this.gameHudVisible || (!global && this.globalCursor)) return;
    // WebKitGTK can deliver a mousemove after the pointer has left the layer
    // surface; trusting it re-enters the island and the auto-close never runs.
    if (!global && this.pointerInside === false) {
      x = -10_000;
      y = -10_000;
    }
    const rect = this.islandRect();
    State.mouseInIsland = { x: x - rect.x, y: y - rect.y };

    // Windows sends no cursor position with an OLE drag, so the drop sequence is
    // fed from the Win32 cursor poll instead — it runs throughout the drag.
    if (UploadSeq.isActive && !UploadSeq.dropped) {
      UploadSeq.updateCursor(State.mouseInIsland.x, State.mouseInIsland.y);
      this.updateDropTarget(State.mouseInIsland.x, State.mouseInIsland.y);
    }

    const folded = State.os === "windows" && State.mode !== "expanded";
    const inIsland = islandContainsPoint(rect, x, y, folded ? 0 : HIT_MARGIN,
      folded ? this.radius.value : 0, this.compactSideBubble ? "round" : this.edge);

    // Recorded before the state machine hears of it: a transition it makes
    // right away (open on hover) reads where the pointer is, and must not see
    // the pointer as still outside.
    const wasIn = this.wasInIsland;
    this.wasInIsland = inIsland;
    if (inIsland && !wasIn) {
      if (this.fsm.state === "coucou") this.greeting.hover();
      this.fsm.mouseEntered();
    }
    if (!inIsland && wasIn) {
      this.fsm.mouseLeft();
    }

    // Bot hover → love
    const overBot = State.mode === "expanded" && State.stateOverride == null && this.isBotHit(x, y);
    if (overBot !== this.botHovering) {
      if (overBot) this.botHoverIn(x, y);
      else this.cancelBotHover();
      this.botHovering = overBot;
      this.ensureRunning();
    }
    if (this.botHovering) {
      const d = Math.hypot(x - this.botHoverStart.x, y - this.botHoverStart.y);
      if (d > 40) {
        this.botHoverStart = { x, y };
        this.scheduleLove();
      }
    }
  }

  /** The greeting and the drop sequence draw a Mochi of their own: not that one. */
  private canDragOut(): boolean {
    if (State.mode === "hidden" || !this.desktop.canPickUp()) return false;
    return !(State.mode === "expanded" && (State.view === "greeting" || this.uploadActive));
  }

  private isBotHit(x: number, y: number): boolean {
    // Out on the desktop, the island's Mochi is invisible: nothing to hit.
    if (State.mochiOnDesktop) return false;
    const rect = this.islandRect();
    const cx = rect.x + this.botCx.value;
    const cy = rect.y + this.botCy.value;
    const radius = this.botSize.value / 2;
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
  }

  private botHoverIn(x: number, y: number) {
    if (performance.now() / 1000 - this.lastLoveTime < 6) return;
    this.botHoverStart = { x, y };
    this.engine.blink();
    this.engine.tgEs = 1.08;
    Sound.play("hover");
    this.scheduleLove();
  }

  private scheduleLove() {
    if (this.botHoverTimer != null) window.clearTimeout(this.botHoverTimer);
    this.botHoverTimer = window.setTimeout(() => {
      this.botHoverTimer = null;
      if (!this.botHovering || State.stateOverride != null) return;
      if (performance.now() / 1000 - this.lastLoveTime < 6) return;
      this.lastLoveTime = performance.now() / 1000;
      this.engine.triggerEmote("love");
      Sound.play("love");
      this.ensureRunning();
    }, 1900);
  }

  private cancelBotHover() {
    if (this.botHoverTimer != null) window.clearTimeout(this.botHoverTimer);
    this.botHoverTimer = null;
    this.engine.tgEs = 1;
  }

  /** Three slaps → dizzy + confused view for 3.3 s, then back. */
  handleDizzy() {
    this.prevViewBeforeConfused = State.view;
    State.stateOverride = "dizzy";
    this.engine.setState("dizzy");
    Sound.play("dizzy");
    this.alert("confused");
    if (this.confusedRecovery != null) window.clearTimeout(this.confusedRecovery);
    this.confusedRecovery = window.setTimeout(() => {
      this.confusedRecovery = null;
      State.stateOverride = null;
      this.engine.setState(State.effectiveState);
      if (State.view === "confused") {
        const fallback = State.defaultView();
        this.setView(this.prevViewBeforeConfused === "confused" ? fallback : this.prevViewBeforeConfused);
      }
      this.engine.triggerEmote("happy");
    }, 3300);
  }

  // ── Frame loop ──────────────────────────────────────────────────────────────

  ensureRunning() {
    if (this.frameRequest !== null || this.drawingFrame || document.hidden) return;
    this.lastFrame = performance.now();
    this.frameRequest = requestAnimationFrame(this.frame);
  }

  private frame = (nowMs: number) => {
    this.frameRequest = null;
    if (document.hidden) return Sound.idle();
    this.drawingFrame = true;
    try {
      if (this.drawFrame(nowMs) || this.dirty) {
        this.frameRequest = requestAnimationFrame(this.frame);
      }
    } finally {
      this.drawingFrame = false;
      if (this.frameRequest === null) Sound.idle();
    }
  };

  private drawFrame(nowMs: number): boolean {
    const dt = Math.min(0.05, (nowMs - this.lastFrame) / 1000);
    this.lastFrame = nowMs;

    if (this.reducedMotion?.matches && (this.width.animating || this.height.animating || this.radius.animating)) {
      this.animateGeometry(false);
    }
    this.width.step(dt, nowMs);
    this.height.step(dt, nowMs);
    this.radius.step(dt, nowMs);
    this.updateNativeSize();
    this.applyGeometry();

    if (this.dirty) {
      this.dirty = false;
      try {
        this.syncDom();
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    }

    const cssMochi = this.usesCssMochi;
    this.updateBotTargets(cssMochi);
    for (const spring of [this.botCx, this.botCy, this.botSize]) {
      if (this.reducedMotion?.matches) spring.set(spring.target);
      else spring.step(dt);
    }
    this.drawBotGlow();

    const greetingActive = State.mode === "expanded" && State.view === "greeting";
    if (greetingActive) {
      const gctx = this.greetingCanvas.getContext("2d");
      if (gctx) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        if (this.greetingCanvas.width !== Math.round(EXPANDED_W * dpr)) {
          this.greetingCanvas.width = Math.round(EXPANDED_W * dpr);
          this.greetingCanvas.height = Math.round(150 * dpr);
        }
        gctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.greeting.draw(gctx);
      }
    } else if (cssMochi) {
      if (!this.cssBot.hidden) this.drawCssBot();
    } else if (!this.gameHudVisible &&
      (State.mode !== "hidden" || this.opensRingVisible || this.closedStyle === "mochi")) {
      // Kept running even while the drop canvas is up, so the island's own Mochi
      // is already in the right place the moment the canvas fades out.
      this.drawBot(dt, this.cssPaintedBot);
    }
    this.cssPaintedBot = cssMochi && !this.cssBot.hidden;
    this.drawServiceBadge();

    const uploadActive = this.uploadActive;
    // A file over the drop card: the sessions it could go to, on the right.
    const listing = uploadActive && State.view === "upload" && State.fileDragOver && !UploadSeq.dropped;
    this.sessionDrop.sync(listing);
    this.uploadCanvas.textRight = listing && dropTargets(State.tasks).length > 0 ? DROP_TEXT_RIGHT_WITH_LIST : this.uploadCanvas.defaultTextRight;
    if (uploadActive) this.uploadCanvas.draw(UploadSeq.frame(), nowMs / 1000);
    this.uploadCanvas.el.classList.toggle("on", uploadActive);
    this.viewsEl.classList.toggle("hidden-by-upload", uploadActive);

    // A ticker scroll that loses its frames freezes mid-way, rows overlapping.
    const viewAnimating = State.mode === "expanded" && this.views.get(State.view)?.tick?.(nowMs) === true;
    if (UploadSeq.isActive) this.stepSequence();

    // Folding geometry still needs frames, including the last frame before resizing.
    const settling =
      this.width.animating || this.height.animating || this.radius.animating;
    const botMoving = !this.botCx.settled || !this.botCy.settled || !this.botSize.settled;
    // Closed, only the folding — and Mochi reaching his place in the closed island.
    const following = this.globalCursor && nowMs < this.followUntil &&
      (State.mode !== "hidden" || this.closedStyle === "mochi");
    return this.gameHudVisible ? settling : State.mode === "hidden"
      ? settling || following || botMoving || (this.closedStyle === "mochi" && nowMs < this.closedAwakeUntil)
      : settling ||
        !this.botCx.settled || !this.botCy.settled || !this.botSize.settled ||
        greetingActive || UploadSeq.isActive || viewAnimating || following ||
        (!cssMochi && !this.reducedMotion?.matches && (State.mode === "expanded" || State.os !== "windows") &&
          (this.ambientMotion ? this.engine.busy : this.engine.activeEffects));
  }

  private get ambientMotion() {
    return !document.hidden && !this.reducedMotion?.matches && !State.paused &&
      (State.mode !== "hidden" || this.gameHudVisible || this.opensRingVisible);
  }

  private syncAmbientMotion() {
    this.islandEl.classList.toggle("ambient-motion-paused", !this.ambientMotion);
  }

  private get usesCssMochi(): boolean {
    if (State.os !== "windows" || State.mode === "hidden" || this.headsetVisible || this.updateHintOn()) return false;
    if (State.mode === "compact") return true;
    return State.view !== "wardrobe" && !this.uploadActive && !State.fileDragOver &&
      !State.stateOverride && !this.engine.foregroundEffect &&
      (this.serviceMochiColor !== null || this.currentMochiOutfit === "none");
  }

  private get currentMochiOutfit() {
    if (State.mode === "expanded" && State.view === "wardrobe") {
      return State.wardrobePreview ?? this.seasons.get(parseOutfit(State.settings.mochiOutfit));
    }
    const service = this.activeServiceMochi;
    const id = service ? SERVICE_MOCHI_IDS[service]
      : State.mode === "expanded" && State.view === "overview" && !State.visibleOverviewPanel
        ? State.focusId ?? State.mainPillId : State.mainPillId;
    return this.seasons.get(mochiOutfitSelection(State.settings, id));
  }

  private get activeServiceMochi(): ServiceMochi | null {
    if (State.mode !== "expanded" || State.view !== "overview" || planCardOpen()) return null;
    const panel = State.visibleOverviewPanel;
    if (panel) return panel === "ponto" || panel === "opens" ? panel : null;
    const focus = State.focusTask?.id;
    if (focus === WHATSAPP_ID) return "whatsapp";
    if (focus === SPOTIFY_ID) return "spotify";
    return null;
  }

  private get serviceMochiColor(): string | null {
    const service = this.activeServiceMochi;
    if (service) return SERVICE_MOCHI_COLORS[service];
    if (State.visibleOverviewPanel || State.mode === "compact") return null;
    const focus = State.focusTask;
    return focus?.isIntegration ? focus.color : null;
  }

  private drawServiceBadge() {
    const service = this.activeServiceMochi;
    const hidden = State.os !== "windows" || !service || State.mochiOnDesktop || this.headsetVisible;
    this.serviceBadgeSlot.hidden = hidden;
    if (hidden || !service) return;
    if (this.serviceBadgeSlot.dataset.service !== service) {
      this.serviceBadgeSlot.dataset.service = service;
      this.serviceBadgeSlot.replaceChildren(serviceBadge(service));
    }
    const size = this.botSize.value * 0.6;
    this.serviceBadgeSlot.style.transform =
      `translate(${this.botCx.value + size * 0.31}px, ${this.botCy.value - size * 0.55}px) scale(${size / CSS_BOT_SIZE})`;
  }

  private drawCssBot() {
    const { cx, cy, size } = this.cssBotPlacement();
    this.cssBot.style.transform = `translate(${cx - size / 2}px, ${cy - size / 2}px) scale(${size / CSS_BOT_SIZE})`;
    setCssMochiEye(this.cssBot, this.engine.cfg.eye);
    setCssMochiOutfit(this.cssBot, this.currentMochiOutfit, State.mode === "compact");
    const color = planCardOpen() ? openPlanColor() : this.serviceMochiColor;
    if (color) this.cssBot.style.setProperty("--mochi-css-color", color);
    else this.cssBot.style.removeProperty("--mochi-css-color");
    this.cssBot.classList.toggle("is-playing", this.mochiDances());
  }

  private cssBotPlacement() {
    const cx = this.botCx.value;
    const cy = this.botCy.value;
    const diameter = this.botSize.value * 0.6;
    if (State.mode !== "compact") return { cx, cy, size: diameter };
    // The shell can finish folding before the character's position spring settles.
    const { w, h } = this.paintedGeometry;
    const size = Math.max(0, Math.min(diameter, (w - 6) / 1.14, h - 6));
    return {
      cx: clamp(cx, size * 0.57 + 3, w - size * 0.57 - 3),
      cy: clamp(cy, size / 2 + 3, h - size / 2 - 3),
      size,
    };
  }

  private updateBotTargets(cssMochi: boolean) {
    const spotifyCard = State.mode === "expanded" && State.view === "overview" &&
      State.focusTask?.id === SPOTIFY_ID && !planCardOpen() && !State.visibleOverviewPanel;
    // The Spotify block is centred above the 10 px bottom padding of #content.
    const cardBottomInset = spotifyCard ? 10 : 0;
    let p = botPosition(State.mode, State.view, this.height.value, State.uploadProgress, cardBottomInset);
    // The closed island with Mochi in it, as on a Mac without a notch.
    if (State.mode === "hidden" && this.closedStyle === "mochi") {
      p = { cx: this.width.value / 2, cy: this.height.value / 2, diameter: CLOSED_BOT_D, opacity: 1 };
    }
    if (this.opensRingVisible) {
      p = { cx: 23, cy: this.height.value / 2 + 1, diameter: CLOSED_BOT_D, opacity: 1 };
    } else if (this.compactSideBubble) {
      p = { cx: SIDE_BUBBLE_SIZE / 2, cy: SIDE_BUBBLE_SIZE / 2, diameter: 28, opacity: 1 };
    } else if (this.taigaVisible) {
      p = { cx: Math.max(450, this.width.value * 0.55), cy: 24, diameter: 19, opacity: this.width.value >= 690 ? 1 : 0 };
    }
    // Under GNOME's panel there is no notch to hide the top of his head: sized
    // for the Mac's notch, he showed cut flat at the screen edge. Whole here.
    if (State.mode === "compact" && this.topPanel > 0) {
      p = { ...p, diameter: COMPACT_BOT_D_PANEL };
    }
    this.botCx.target = p.cx;
    this.botCy.target = p.cy;
    this.botSize.target = p.diameter / 0.6;

    const greetingActive = State.mode === "expanded" && State.view === "greeting";
    // The drop canvas draws its own Mochi; two of them would overlap. Out on the
    // desktop, he isn't here at all.
    const away = State.mochiOnDesktop && !this.opensRingVisible;
    const visible = p.opacity > 0 && !greetingActive && !this.uploadActive && !away && !this.gameHudVisible;
    this.botCanvas.style.opacity = visible && !cssMochi ? "1" : "0";
    this.cssBot.hidden = !visible || !cssMochi;

    this.botGlow.hidden = !visible || State.mode !== "expanded" || State.view === "uploading";
  }

  private drawBotGlow() {
    if (this.botGlow.hidden) return;
    const diameter = this.botSize.value * 0.6 * 2.2;
    const color = glowColor(State.effectiveState, this.currentMochiOutfit);
    if (this.botGlow.dataset.color !== color) {
      this.botGlow.dataset.color = color;
      this.botGlow.style.setProperty("--bot-glow-color", color);
    }
    this.botGlow.style.transform = `translate(${this.botCx.value - diameter / 2}px, ${this.botCy.value - diameter / 2}px) scale(${diameter / 100})`;
    this.botGlow.style.opacity = String(botGlowOpacity(State.effectiveState));
  }

  private drawBot(dt: number, fromCss: boolean) {
    const size = this.botSize.value;
    const w = Math.max(1, size);
    const hCss = w + BOT_OVERHANG;
    const wCss = w + BOT_SIDE * 2;
    const displayScale = window.devicePixelRatio || 1;
    const dpr = Math.min(3, Math.max(2, displayScale));
    // The bitmap only ever grows (to the biggest Mochi yet, at least
    // BOT_CANVAS_MIN), and Mochi is drawn centred in it. Resized every frame of
    // a shrink, WebKitGTK kept the bigger old bitmap on screen: a frozen second
    // Mochi over the closed island. Also drawn at the current ratio, so a
    // bitmap sized for another monitor's would show Mochi too big and cut.
    if (w > this.canvasPx || this.canvasDpr !== dpr) {
      this.canvasPx = Math.max(Math.ceil(w), BOT_CANVAS_MIN, this.canvasDpr === dpr ? this.canvasPx : 0);
      this.canvasDpr = dpr;
      const fw = this.canvasPx + BOT_SIDE * 2;
      const fh = this.canvasPx + BOT_OVERHANG + BOT_TOP;
      this.botCanvas.width = Math.round(fw * dpr);
      this.botCanvas.height = Math.round(fh * dpr);
      this.botCanvas.style.width = `${fw}px`;
      this.botCanvas.style.height = `${fh}px`;
    }
    const fw = this.canvasPx + BOT_SIDE * 2;
    const fh = this.canvasPx + BOT_OVERHANG;
    const ox = (fw - wCss) / 2;
    const oy = (fh - hCss) / 2 + BOT_TOP;
    const x = this.botCx.value - fw / 2;
    const y = this.botCy.value - BOT_OVERHANG / 2 - fh / 2 - BOT_TOP;
    const pixelX = Math.round(x * displayScale) / displayScale;
    const pixelY = Math.round(y * displayScale) / displayScale;
    // Align the bitmap to physical pixels while keeping the drawing itself on its smooth, fractional path.
    this.botCanvas.style.transform = `translate(${pixelX}px, ${pixelY}px)`;
    if (this.headsetVisible) {
      const width = size * 1.02;
      this.headset.style.transform = `translate(${this.botCx.value - width / 2}px, ${this.botCy.value - width * 0.42}px) scale(${width / 100})`;
    }

    const ctx = this.botCanvas.getContext("2d");
    if (!ctx) return;

    // A new Coucou waits: over an idle or sleeping Mochi, the blue and the arrow
    // badge (whats-new.ts). Anything Mochi has to say comes first.
    this.engine.setUpdateHint(this.updateHintOn() && !this.headsetVisible ? UPDATE_BLUE_RGB : null);
    // While a plan card is open Mochi wears the plan's colour, like its pill.
    const serviceColor = this.serviceMochiColor;
    this.engine.bodyColor = planCardOpen()
      ? hexToRGB(openPlanColor())
      : this.engine.showsUpdateHint
        ? UPDATE_BLUE_RGB
        : serviceColor
          ? hexToRGB(serviceColor)
          : null;
    this.engine.particleOverhang = BOT_OVERHANG;
    const closed = State.mode === "hidden";
    this.engine.autonomousLook = !closed && !this.globalCursor && this.ambientMotion;
    this.engine.lookX = this.globalCursor
      ? Math.tanh((State.mouseInIsland.x - this.botCx.value) / 260) : closed ? this.closedLook.x : 0;
    this.engine.lookY = this.globalCursor
      ? -Math.tanh((State.mouseInIsland.y - this.botCy.value) / 200) : closed ? this.closedLook.y : 0;
    if (this.engine.morph > 0.3) {
      this.engine.slotHTarget = State.fileDragOver ? 0.2 : 0;
    } else {
      this.engine.slotHTarget = 0;
      if (this.engine.morph < 0.05) {
        this.engine.slotH = 0;
        this.engine.slotHVel = 0;
      }
    }
    const inWardrobe = State.mode === "expanded" && State.view === "wardrobe";
    this.engine.setOutfit(this.headsetVisible ? "none" : this.currentMochiOutfit, !fromCss && !inWardrobe && !this.reducedMotion?.matches);
    const animate = !this.reducedMotion?.matches && (State.os !== "windows" || State.mode !== "compact" || this.opensRingVisible);
    if (animate) {
      this.engine.setDancing(this.ambientMotion && this.mochiDances());
      this.engine.update(dt);
    }
    // Cleared in device pixels, the whole canvas. At a fractional scale (150 %)
    // the canvas is a whole number of pixels but `hCss * dpr` is not: clearing
    // in CSS units left the last row half-cleared, and whatever once passed
    // through it (a hat in a roll) piled up there into a coloured bar.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.botCanvas.width, this.botCanvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, (ox + BOT_SIDE + x - pixelX) * dpr, (oy + y - pixelY) * dpr);
    ctx.save();
    if (animate) this.engine.applyDance(ctx, w, hCss);
    this.engine.draw(ctx, w, hCss);
    ctx.restore();
  }

  private mochiDances() {
    if (State.visibleOverviewPanel || this.headsetVisible) return false;
    const state = State.effectiveState;
    const mode = State.mode;
    const view = State.view;
    const focusId = State.focusTask?.id;
    return islandDances({ music: State.spotifyPlaying, state, mode, view, focusId }) ||
      yandexIslandDances({ music: State.yandexMusicPlaying, state, mode, view, focusId });
  }

  private syncCountdown() {
    // The state machine's own deadline, so the bar follows an auto-close delay
    // edited while the countdown runs.
    const dueAt = this.fsm.homeCollapseDueAt;
    this.countdownAnimation?.cancel();
    this.countdownAnimation = null;
    if (State.mode !== "expanded" || State.isPinned || dueAt == null || document.hidden || this.reducedMotion?.matches) return;
    const windowMs = Math.min(10_000, this.fsm.homeToPetitDelay * 600);
    const remaining = dueAt - performance.now();
    if (remaining <= 0 || windowMs <= 0) return;
    this.countdownAnimation = this.countdown.animate?.(
      [{ transform: `translateX(-50%) scaleX(${Math.min(remaining / windowMs, 1)})` }, { transform: "translateX(-50%) scaleX(0)" }],
      { duration: Math.min(remaining, windowMs), delay: Math.max(0, remaining - windowMs), fill: "forwards" },
    ) ?? null;
  }

  // ── DOM sync ────────────────────────────────────────────────────────────────

  private syncDom() {
    const expanded = State.mode === "expanded";
    const greetingActive = expanded && State.view === "greeting";

    const live = expanded && !greetingActive;
    this.contentEl.style.opacity = live ? "1" : "0";
    this.contentEl.inert = !live;
    // While the drop sequence owns the body its buttons are painted on the canvas
    // underneath, so only the header may keep taking clicks up here.
    this.contentEl.style.pointerEvents = live && !this.uploadActive ? "auto" : "none";
    this.header.el.style.pointerEvents = live ? "auto" : "none";
    this.greetingCanvas.style.display = greetingActive ? "block" : "none";

    // Leaving the greeting, however it ends, lets its sound fade out.
    if (this.greetingShown && !greetingActive) this.greeting.leave();
    this.greetingShown = greetingActive;
    // A wardrobe try-on never outlives the wardrobe.
    if (State.wardrobePreview && !(expanded && State.view === "wardrobe")) State.wardrobePreview = null;

    if (expanded) {
      this.header.sync();
      for (const [name, view] of this.views) {
        const on = name === State.view;
        view.el.classList.toggle("on", on);
        view.el.inert = !on;
        if (on) view.sync();
      }
    }

    // The chat and the launch card are the views with a text field, so they
    // are the only time the island is allowed to take keyboard focus.
    if (!expanded) {
      this.lastSyncedView = null;
    } else if (this.lastSyncedView !== State.view) {
      const wasChat = this.lastSyncedView != null && TYPING_VIEWS.has(this.lastSyncedView);
      this.lastSyncedView = State.view;
      if (TYPING_VIEWS.has(State.view) && !this.gameHudVisible) {
        const view = State.view;
        void Bridge.focusWindow(true);
        window.setTimeout(() => {
          if (State.mode === "expanded" && State.view === view) this.views.get(view)?.focus?.();
        }, 120);
      } else if (wasChat) {
        void Bridge.focusWindow(false);
      }
    }

    // The Windows pill leaves the space to the central status text.
    const showGrid = State.os !== "windows" && State.mode === "compact" && !this.gameHudVisible && !this.opensRingVisible;
    this.miniGrid.hidden = !showGrid;
    const others = showGrid ? State.otherTasks.slice(0, 4) : [];
    if (showGrid) {
      const playing = State.spotifyPlaying;
      const key = others.map((t) => t.id === SPOTIFY_ID ? `${t.id}:${playing}` : t.id).join("|");
      if (this.miniGrid.dataset.key !== key) {
        this.miniGrid.dataset.key = key;
        this.miniGrid.replaceChildren();
        for (const t of others) {
          this.miniGrid.append(t.id === SPOTIFY_ID ? createServiceMochi("spotify", 13, playing)
            : t.id === WHATSAPP_ID ? createServiceMochi("whatsapp", 13) : createMiniBot(t, 13));
        }
      }
    }

    // Compact Claude plan indicator
    const showPlan = showGrid && claudeCompactPillVisible();
    this.compactPlan.style.opacity = showPlan ? "1" : "0";
    this.compactPlan.style.pointerEvents = showPlan ? "auto" : "none";
    const right = others.length ? 12 + others.length * 16 + 4 : 12;
    if (showPlan) {
      this.compactPlan.style.right = `${right}px`;
      const pct = dominantPct(State.planUsage);
      const color = planColor(pct);
      this.compactPlan.style.setProperty("--plan", color);
      this.compactPlanLabel.textContent = pct != null ? `${Math.round(pct)}%` : "—";
    }
    this.clockEl.style.right = this.edge === "left" ? "" : `${right + (showPlan ? this.compactPlan.offsetWidth + 5 : 0)}px`;

    this.updateClock();
    if (State.paused && this.closedLife !== null) this.scheduleClosedLife();

    syncMiniBotStates(this.islandEl, State.tasks);
    const headset = this.headsetVisible;
    this.headset.classList.toggle("on", headset);
    this.headset.classList.toggle("ringing", headset && OpensCalls.call?.phase === "ringing");
    this.engine.setState(headset || State.visibleOverviewPanel ? "idle" : State.effectiveState);
  }

  setCurrentMedia(media: CompactMedia | null) {
    this.currentMedia = media;
    this.syncCompactActivity();
    this.updateClock();
    if (State.visibleOverviewPanel === "media") State.notify();
  }

  setAgendaReminder(title: string | null, count: number) {
    const previousCount = this.agendaReminder?.count ?? 0;
    this.agendaReminder = title === null ? null : { title, count };
    this.agendaAlert.setAttribute("aria-label", count > 1
      ? t("{0} pending reminders", { 0: count }) : t("Open pending reminder"));
    this.agendaAlert.title = title ?? t("Open pending reminder");
    this.syncCompactActivity();
    this.updateClock();
    if (!document.hidden && this.compactSideBubble && previousCount > 0 && count > previousCount) {
      for (const animation of this.islandEl.getAnimations?.({ subtree: true }) ?? []) {
        if (!("animationName" in animation)) continue;
        if (animation.animationName !== "side-agenda-ring" && animation.animationName !== "side-agenda-badge") continue;
        animation.currentTime = 0;
        animation.play();
      }
    }
  }

  private get activeOpensPause() {
    return State.settings.opensEnabled ? OpensPause.current : null;
  }

  private get playingMedia() {
    if (State.os === "windows") return this.currentMedia?.playing ? this.currentMedia : null;
    return State.spotifyPlaying ? Spotify.state.track : null;
  }

  private syncCompactActivity() {
    if (State.os !== "windows") return;
    const reminder = this.agendaReminder !== null && !State.paused && !this.gameHudVisible;
    this.fsm.setCompactActivity(!State.paused && (reminder || this.activeOpensPause !== null || this.playingMedia !== null));
    if (reminder && this.fsm.state === "hidden") this.revealSilently();
  }

  /** The middle of the compact island has one owner at a time. */
  private updateClock() {
    const source = this.notificationPreview?.source;
    if (source && (State.paused || State.muteGameNotifications || !State.settings.activeIntegrations.includes(source) ||
        (source === DISCORD_ID && (!State.settings.discord.monitor || !State.settings.discord.alerts)))) {
      this.clearNotificationPreview();
    }
    this.updateClosed();
    const style = this.closedStyle;
    const track = Spotify.state.track;
    const visible = !document.hidden && !State.paused && !this.gameHudVisible && !this.opensRingVisible;
    const compact = visible && State.mode === "compact";
    const reminder = visible ? this.agendaReminder : null;
    const side = compact && this.edge === "left";
    const top = compact && !side;
    this.islandEl.classList.toggle("agenda-due", reminder !== null && State.mode !== "hidden" && !side);
    this.agendaAlert.hidden = !top || reminder === null;
    const sideKind = !side ? "" : reminder ? "agenda" : this.activeOpensPause ? "pause" : this.playingMedia ? "media" : "";
    const overdueCount = side ? reminder?.count ?? 0 : 0;
    this.islandEl.classList.toggle("side-agenda-due", sideKind === "agenda");
    const countText = overdueCount > 99 ? "99+" : overdueCount > 0 ? String(overdueCount) : "";
    if (this.sideStatus.textContent !== countText) this.sideStatus.textContent = countText;
    if (this.sideStatus.dataset.kind !== sideKind) this.sideStatus.dataset.kind = sideKind;
    this.sideStatus.hidden = !sideKind;
    if (sideKind) {
      const label = sideKind === "agenda"
        ? overdueCount > 1 ? t("{0} pending reminders", { 0: overdueCount }) : t("Overdue reminder")
        : sideKind === "pause" ? t("Opnes paused") : t("Media playing");
      this.sideStatus.setAttribute("aria-label", label);
    }
    const preview = this.notificationPreview;
    const pause = top && !reminder ? this.activeOpensPause : null;
    const media = top && !pause && !reminder ? this.playingMedia : null;
    const idleClock = top && !reminder && !pause && !media && !preview && State.settings.showClock;
    const clockNeeded = visible && !preview && (
      idleClock ||
      (State.mode === "hidden" && this.closedShows && (style === "time" || style === "datetime" || style === "claude" ||
        (style === "music" && (!State.spotifyPlaying || !track?.title))))
    );
    if (clockNeeded) {
      this.clockTimer ??= window.setTimeout(() => {
        this.clockTimer = undefined;
        this.updateClock();
      }, 60_000 - Date.now() % 60_000);
    } else if (this.clockTimer !== undefined) {
      window.clearTimeout(this.clockTimer);
      this.clockTimer = undefined;
    }
    const now = Date.now();
    if (pause) {
      this.compactPauseTimer ??= window.setTimeout(() => {
        this.compactPauseTimer = undefined;
        this.updateClock();
      }, 1_000 - Math.max(0, now - pause.startedAt) % 1_000);
    } else if (this.compactPauseTimer !== undefined) {
      window.clearTimeout(this.compactPauseTimer);
      this.compactPauseTimer = undefined;
    }
    const on = top && (reminder !== null || pause !== null || media !== null || idleClock || preview !== null);
    const opacity = on ? "1" : "0";
    if (this.clockEl.style.opacity !== opacity) this.clockEl.style.opacity = opacity;
    if (!on) return;
    const date = new Date(now);
    const time = date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const shortDate = date.toLocaleDateString("pt-BR", { weekday: "short", day: "numeric", month: "short" });
    const text = reminder?.title ?? (pause ? pause.name ?? "Em pausa" : media?.title ?? preview?.text ?? `${shortDate} ${time}`);
    const detail = pause ? opensPauseElapsed(pause.startedAt, now) : media?.artist ? `· ${media.artist}` : "";
    if (this.clockText.textContent !== text) this.clockText.textContent = text;
    if (this.clockDetail.textContent !== detail) this.clockDetail.textContent = detail;
    this.clockText.hidden = !text;
    this.clockDetail.hidden = !detail;
    this.musicIndicator.hidden = !media;
    this.clockEl.dataset.kind = reminder ? "agenda" : pause ? "pause" : media ? "media" : "clock";
  }

  /** Applies settings coming from Rust at boot. */
  applySettings() {
    // The closed island may have changed: what it shows, or whether it shows.
    this.closedKey = "";
    this.updateClock();
    if (State.mode === "hidden" || this.paintedGeometry.edge !== this.edge) {
      this.animateGeometry(true);
      if (this.collapsed) this.sendCollapsedSize();
    }
    this.scheduleClosedLife();
    Sound.setEnabled(State.settings.soundEnabled);
    Sound.setVolume(State.settings.soundVolume);
    if (State.os === "windows") {
      const seconds = (value: number, max: number, fallback: number) =>
        Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : fallback;
      this.fsm.configureClockStage(
        seconds(State.settings.compactToClockInterval, 120, WINDOWS_ISLAND_TIMINGS.compactToClockInterval),
        seconds(State.settings.clockToHiddenInterval, 120, WINDOWS_ISLAND_TIMINGS.clockToHiddenInterval),
      );
      this.fsm.homeToPetitDelay = seconds(State.settings.autoCloseInterval, 60, WINDOWS_ISLAND_TIMINGS.autoCloseInterval);
    } else {
      this.fsm.homeToPetitDelay = State.settings.autoCloseInterval;
    }
    this.fsm.openOnHover = this.edge === "left" || State.settings.openOnHover;
    State.notify();
  }

  get panelSize() {
    return { w: PANEL_W, h: PANEL_H };
  }

  get chatHeight() {
    return chatPromptHeight(State.chatHistory.length);
  }
}
