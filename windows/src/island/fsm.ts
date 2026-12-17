// Island open/close FSM — port of IslandStateMachine.swift.
// No DOM, no Tauri: it only reports transitions.

export type FsmState = "hidden" | "clock" | "petit" | "home" | "coucou";

export class IslandStateMachine {
  state: FsmState = "hidden";

  onTransition: ((from: FsmState, to: FsmState) => void) | null = null;

  /**
   * home → petit delay, seconds: the auto-close preference. Changing it while a
   * countdown runs starts that countdown again with the new delay, so an edit in
   * Settings applies at once (IslandStateMachine.homeToPetitDelay on macOS).
   */
  get homeToPetitDelay(): number {
    return this.homeDelay;
  }
  set homeToPetitDelay(seconds: number) {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds === this.homeDelay) return;
    this.homeDelay = seconds;
    if (this.state === "home" && (this.homeCollapse != null || (this.compactDelay !== null && !this.pointerInside))) {
      this.scheduleHomeCollapse();
    }
  }
  /** The legacy compact → closed delay used on platforms without a clock stage. */
  petitToHiddenDelay = 60;

  configureClockStage(compactSeconds: number, clockSeconds: number) {
    const compactChanged = this.compactDelay !== compactSeconds;
    const clockChanged = this.clockDelay !== clockSeconds;
    this.compactDelay = compactSeconds;
    this.clockDelay = clockSeconds;
    if (compactChanged && this.state === "petit" && !this.pointerInside) this.schedulePetitHide();
    if (clockChanged && this.state === "clock") this.scheduleClockHide();
  }

  setCompactActivity(active: boolean) {
    if (this.compactActivity === active) return;
    this.compactActivity = active;
    if (active) {
      this.clear("petitHide");
      if (this.state === "clock") this.reveal();
    } else if (this.state === "petit" && !this.pointerInside) {
      this.schedulePetitHide();
    }
  }
  /** coucou → petit once the greeting animation ends (no hover). */
  greetAutoCollapseDelay = 0.6;
  /** coucou → petit while the mouse hovers the greeting. */
  greetHoverCollapseDelay = 10;
  /** Manual pin. Approval and card flows have independent protection. */
  pinned = false;
  private flowProtected = false;

  get protectedFromCollapse(): boolean {
    return this.pinned || this.flowProtected;
  }

  setOpenProtection(manual: boolean, flow: boolean) {
    const wasProtected = this.protectedFromCollapse;
    this.pinned = manual;
    this.flowProtected = flow;
    if (wasProtected === this.protectedFromCollapse) return;
    if (this.protectedFromCollapse) {
      this.clear("homeCollapse");
      this.clear("petitHide");
    } else if (!this.pointerInside) {
      if (this.state === "home") this.scheduleHomeCollapse();
      if (this.state === "petit") this.schedulePetitHide();
    }
  }
  /**
   * Hovering opens the island all the way instead of peeking (Settings →
   * General → Open on hover, off by default), as IslandStateMachine.openOnHover.
   */
  openOnHover = false;
  /** Grace period after the pointer leaves a hover-opened island, seconds. */
  hoverCloseDelay = 0.6;
  /** How long the pointer rests on the compact island before Open on hover opens it, seconds. */
  hoverOpenDelay = 0.5;
  /** Open because of a hover, until the user clicks inside it. */
  get openedByHover(): boolean {
    return this.byHover;
  }

  /**
   * When the open island will fold, on the performance.now() clock, while the
   * mouse-leave countdown runs; null otherwise. The island draws its countdown
   * bar from it.
   */
  homeCollapseDueAt: number | null = null;
  onHomeCollapseDeadline?: () => void;

  private setHomeCollapseDeadline(deadline: number | null) {
    if (this.homeCollapseDueAt === deadline) return;
    this.homeCollapseDueAt = deadline;
    this.onHomeCollapseDeadline?.();
  }

  private homeDelay = 15;
  private compactDelay: number | null = null;
  private compactActivity = false;
  private clockDelay = 0;
  private pointerInside = false;
  private byHover = false;
  private petitHide: number | null = null;
  private clockHide: number | null = null;
  private homeCollapse: number | null = null;
  private greetCollapse: number | null = null;
  private hoverOpen: number | null = null;

  // ── Inputs ──────────────────────────────────────────────────────────────────

  launch() {
    this.cancelTimers();
    this.transition("coucou");
  }

  mouseEntered() {
    this.pointerInside = true;
    switch (this.state) {
      case "hidden":
      case "clock":
        // The closed island only peeks: a PC has no notch, so the pointer
        // lands on it far more often than on a Mac's, on its way elsewhere.
        this.cancelTimers();
        this.transition("petit");
        if (this.openOnHover && !this.protectedFromCollapse) this.scheduleHoverOpen();
        break;
      case "petit":
        this.clear("petitHide");
        // Open on hover: once the pointer rests on the compact island.
        if (this.openOnHover && !this.protectedFromCollapse) this.scheduleHoverOpen();
        break;
      case "home":
        this.clear("homeCollapse");
        break;
      case "coucou":
        this.scheduleGreetCollapse(this.greetHoverCollapseDelay);
        break;
    }
  }

  mouseLeft() {
    this.pointerInside = false;
    this.clear("hoverOpen");
    switch (this.state) {
      case "hidden":
      case "clock":
        break;
      case "petit":
        this.schedulePetitHide();
        break;
      case "home":
        this.scheduleHomeCollapse();
        break;
      case "coucou":
        this.clear("greetCollapse");
        this.transition("petit");
        break;
    }
  }

  click() {
    this.byHover = false;
    if (this.state !== "petit" && this.state !== "clock") return;
    this.cancelTimers();
    this.transition("home");
  }

  /** Greeting animation finished (T.end). Doesn't override a running hover timer. */
  greetComplete() {
    if (this.state !== "coucou") return;
    if (this.greetCollapse == null) this.scheduleGreetCollapse(this.greetAutoCollapseDelay);
  }

  /** Non-alert work event: show compact from hidden. */
  reveal() {
    if (this.state !== "hidden" && this.state !== "clock") return;
    this.cancelTimers();
    this.transition("petit");
    this.schedulePetitHide();
  }

  /**
   * The user clicked inside the island: a hover-opened island now stays like
   * any open island (normal auto-close) instead of folding once the pointer leaves.
   */
  userInteracted() {
    const wasHoverOpened = this.byHover;
    this.byHover = false;
    if (this.state === "home" && ((wasHoverOpened && this.homeCollapse != null) ||
        (this.compactDelay !== null && !this.pointerInside))) this.scheduleHomeCollapse();
  }

  outsideClick() {
    if (this.compactDelay !== null && this.state === "home" && this.homeDelay === 0 && !this.protectedFromCollapse) {
      this.forcePetit();
    }
  }

  /** Alert or explicit request: open straight to expanded. */
  forceHome() {
    this.byHover = false;
    this.cancelTimers();
    this.transition("home");
    if (this.compactDelay !== null && !this.pointerInside && this.homeCollapse == null) this.scheduleHomeCollapse();
  }

  /// Explicit close (OK button, Escape, an alert being answered).
  forcePetit() {
    this.byHover = false;
    this.cancelTimers();
    this.transition("petit");
    if (this.compactDelay !== null && !this.pointerInside && this.petitHide == null) this.schedulePetitHide();
  }

  forceHidden() {
    this.byHover = false;
    this.cancelTimers();
    this.pointerInside = false;
    this.transition("hidden");
  }

  // ── Timers ──────────────────────────────────────────────────────────────────

  private schedulePetitHide() {
    this.clear("petitHide");
    // A card folded away while it waits for an answer keeps the compact island
    // on screen, so it can be reopened (isHeldOpen on macOS).
    const seconds = this.compactDelay ?? this.petitToHiddenDelay;
    if (this.protectedFromCollapse || this.compactActivity || seconds === 0) return;
    this.petitHide = window.setTimeout(() => {
      this.petitHide = null;
      if (this.state === "petit" && !this.protectedFromCollapse && !this.compactActivity) {
        this.transition(this.compactDelay === null ? "hidden" : "clock");
      }
    }, seconds * 1000);
  }

  private scheduleClockHide() {
    this.clear("clockHide");
    if (this.clockDelay === 0) return;
    this.clockHide = window.setTimeout(() => {
      this.clockHide = null;
      if (this.state === "clock") this.transition("hidden");
    }, this.clockDelay * 1000);
  }

  private scheduleHomeCollapse() {
    this.clear("homeCollapse");
    const seconds = this.compactDelay === null && this.byHover ? this.hoverCloseDelay : this.homeDelay;
    if (this.protectedFromCollapse || (this.compactDelay !== null && seconds === 0)) return;
    const ms = seconds * 1000;
    this.setHomeCollapseDeadline(performance.now() + ms);
    this.homeCollapse = window.setTimeout(() => {
      this.homeCollapse = null;
      this.setHomeCollapseDeadline(null);
      // An alert pinned while the countdown ran keeps the island open.
      if (this.state === "home" && !this.protectedFromCollapse) {
        this.byHover = false;
        this.transition("petit");
      }
    }, ms);
  }

  private scheduleHoverOpen() {
    this.clear("hoverOpen");
    this.hoverOpen = window.setTimeout(() => {
      this.hoverOpen = null;
      if (this.state !== "petit" || this.protectedFromCollapse || !this.openOnHover) return;
      this.cancelTimers();
      this.byHover = true;
      this.transition("home");
    }, this.hoverOpenDelay * 1000);
  }

  private scheduleGreetCollapse(delay: number) {
    this.clear("greetCollapse");
    this.greetCollapse = window.setTimeout(() => {
      this.greetCollapse = null;
      if (this.state === "coucou") this.transition("petit");
    }, delay * 1000);
  }

  private clear(which: "petitHide" | "clockHide" | "homeCollapse" | "greetCollapse" | "hoverOpen") {
    const id = this[which];
    if (id != null) window.clearTimeout(id);
    this[which] = null;
    if (which === "homeCollapse") this.setHomeCollapseDeadline(null);
  }

  cancelTimers() {
    this.clear("hoverOpen");
    this.clear("petitHide");
    this.clear("clockHide");
    this.clear("homeCollapse");
    this.clear("greetCollapse");
  }

  private transition(next: FsmState) {
    if (next === this.state) return;
    const from = this.state;
    this.state = next;
    this.onTransition?.(from, next);
    if (next === "clock" && this.state === "clock") this.scheduleClockHide();
  }
}
