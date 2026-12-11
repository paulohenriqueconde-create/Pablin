import { Bridge } from "../core/bridge";
import { opensError, opensPauseElapsed, type OpensState } from "../core/opens";
import { State } from "../core/state";
import { t, tl } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";
import { actOnOpensCall, changeOpensPause, OpensCalls, OpensPause, readOpensState } from "../island/opens";
import { buildOpensIncomingCall } from "./opens-call";

export function buildOpensCard(keyboard: (on: boolean) => void, holdOpen: (on: boolean) => void) {
  let state: OpensState | null = null;
  let active = false;
  let generation = 0;
  let busy = false;
  let editing = false;
  let syncedCall = OpensCalls.call;
  let syncedPending = OpensCalls.pending;
  let syncedError = OpensCalls.error;
  let syncedPause = OpensPause.current;
  let surveyRequested = false;
  let dialFeedback: { id: string; extension: string } | null = null;
  let pauseTimer: number | null = null;

  const badgeLabel = h("span", { class: "opens-badge-label", "aria-live": "polite" });
  const elapsed = h("span", { class: "opens-pause-elapsed", role: "timer", hidden: true });
  const badge = h("span", { class: "opens-badge" }, badgeLabel, elapsed);
  const extension = h("span", { class: "opens-extension" });
  const incoming = buildOpensIncomingCall(false);
  const survey = h("button", {
    type: "button", class: "opens-button opens-survey", hidden: true,
    onclick: async () => {
      const callId = OpensCalls.call?.id;
      setFeedback("");
      if (await actOnOpensCall("survey")) {
        if (OpensCalls.call?.id === callId) surveyRequested = true;
        setFeedback(t("Survey control activated in Opens."), "sent");
        update();
      }
    },
  }, tl("Send to survey"));
  const hangup = h("button", {
    type: "button", class: "opens-button opens-decline", hidden: true,
    onclick: async () => {
      if (await actOnOpensCall("hangup") && state && !OpensCalls.call) {
        state.onCall = false;
        update();
      }
    },
  }, tl("Hang up"));
  const callError = h("div", { class: "opens-feedback", "data-kind": "error", role: "status" });
  const message = h("div", { class: "opens-feedback", role: "status" });
  const reason = h("select", {
    class: "opens-field", "aria-label": tl("Pause reason"), disabled: true,
  });
  const number = h("input", {
    type: "tel", inputmode: "tel", maxlength: 40, autocomplete: "off",
    class: "opens-field", placeholder: tl("Phone number with area code…"),
    "aria-label": tl("Phone number with area code…"),
  });
  const refresh = h("button", {
    type: "button", class: "opens-button opens-refresh",
    title: tl("Refresh Opens status"), "aria-label": tl("Refresh Opens status"),
    onclick: () => void readStatus(),
  }, svg(ICONS.refresh, 14, { stroke: 1.7 }));
  const pause = h("button", {
    type: "button", class: "opens-button", onclick: () => void changePause(),
  });
  const unpause = h("button", {
    type: "button", class: "opens-button", onclick: () => void changePause(true),
  }, tl("End pause"));
  const dial = h("button", { type: "submit", class: "opens-button" }, tl("Call"));
  const dialForm = h("form", { class: "opens-row" }, number, dial);
  const el = h("div", { class: "int-card opens-card", "aria-label": "Opens Manager" },
    h("div", { class: "int-head opens-head" }, h("b", { text: "Opens Manager" }),
      h("div", { class: "opens-row" }, survey, refresh)),
    incoming.el,
    h("div", { class: "opens-blocks" },
      h("div", { class: "opens-block" },
        h("div", { class: "opens-caption" }, h("b", {}, tl("Pause control")), badge),
        reason,
        h("div", { class: "opens-row" }, pause, unpause),
      ),
      h("div", { class: "opens-block" },
        h("div", { class: "opens-caption" }, h("b", {}, tl("Quick dial"))),
        dialForm,
        h("div", { class: "opens-row opens-dial-info" }, extension, hangup),
      ),
    ),
    message, callError,
  );

  function paintState(next: OpensState | null) {
    const selected = reason.value;
    state = next;
    reason.replaceChildren(
      h("option", { value: "", disabled: true }, tl("Select pause reason")),
      ...(next?.pauses ?? []).map(({ name }) => h("option", { value: name, text: name })),
    );
    reason.value = next?.pauses.some((item) => item.name === selected) ? selected : "";
    update();
  }

  function paintElapsed() {
    const pause = OpensPause.current;
    const value = pause ? opensPauseElapsed(pause.startedAt) : "";
    if (elapsed.textContent !== value) {
      elapsed.textContent = value;
      elapsed.hidden = value === "";
    }
    const title = value ? `${badgeLabel.textContent} · ${value}` : badgeLabel.textContent ?? "";
    if (badge.title !== title) badge.title = title;
  }

  function pauseTimerVisible() {
    return active && OpensPause.current !== null && el.isConnected && !document.hidden;
  }

  function syncPauseTimer() {
    paintElapsed();
    if (!pauseTimerVisible()) {
      if (pauseTimer !== null) window.clearTimeout(pauseTimer);
      pauseTimer = null;
      return;
    }
    if (pauseTimer === null) {
      const now = Date.now();
      const elapsed = Math.max(0, now - (OpensPause.current?.startedAt ?? now));
      pauseTimer = window.setTimeout(() => {
        pauseTimer = null;
        if (pauseTimerVisible()) syncPauseTimer();
      }, 1_000 - elapsed % 1_000);
    }
  }

  function update() {
    const call = OpensCalls.call;
    const currentPause = OpensPause.current;
    if (state && syncedCall && !call) state.onCall = false;
    const onCall = call ? call.phase === "active" : !!state?.onCall;
    if ((syncedCall && syncedCall.id !== call?.id) || ((state || call) && !onCall)) surveyRequested = false;
    if (dialFeedback && !busy) {
      if (call?.id === dialFeedback.id) {
        if (call.phase === "active") {
          setFeedback(t("Opens confirmed the call on extension {0}.", { 0: dialFeedback.extension }), "sent");
        } else if (call.autoAnswerFailed) {
          setFeedback("");
        } else if (call.answerRequested) {
          setFeedback(t("Confirming answer in the Opens webphone…"));
        } else {
          setFeedback(t("Waiting for extension {0} to answer.", { 0: dialFeedback.extension }));
        }
      } else if (syncedCall?.id === dialFeedback.id) {
        dialFeedback = null;
        setFeedback("");
      }
    }
    const status = currentPause
      ? (currentPause.name ? t("On pause: {0}", { 0: currentPause.name }) : t("On pause"))
      : !state ? "—" : onCall ? t("On a call") : t("Available");
    if (badgeLabel.textContent !== status) badgeLabel.textContent = status;
    badge.dataset.status = currentPause ? "busy" : !state ? "" : onCall ? "busy" : "available";
    syncPauseTimer();
    extension.textContent = state?.extension
      ? t("Extension: {0}", { 0: state.extension }) : t("Extension: —");
    extension.title = extension.textContent;
    pause.textContent = currentPause ? t("Change pause") : t("Pause operator");
    refresh.disabled = busy;
    reason.disabled = busy || !state?.pauses.length;
    pause.disabled = reason.disabled || !reason.value ||
      currentPause?.name?.toLocaleLowerCase("pt-BR") === reason.value.trim().toLocaleLowerCase("pt-BR");
    unpause.hidden = currentPause === null;
    unpause.disabled = busy || !state;
    const digits = number.value.replace(/\D/g, "").length;
    syncedCall = call;
    syncedPending = OpensCalls.pending;
    syncedError = OpensCalls.error;
    syncedPause = currentPause;
    const showCallActions = call?.phase === "ringing" ||
      (call?.phase === "dialing" && !!call.callbackExtension && !!call.autoAnswerFailed);
    incoming.sync(active && showCallActions);
    survey.hidden = !active || !onCall;
    survey.disabled = busy || OpensCalls.pending || surveyRequested;
    hangup.hidden = showCallActions || (!state?.onCall && !call);
    hangup.disabled = OpensCalls.pending;
    callError.textContent = OpensCalls.error || (call?.autoAnswerFailed
      ? (call.autoAnswerError === "callInputUnconfirmed"
        ? t("Opens did not confirm the answer. Check the webphone.")
        : call.autoAnswerError ? opensError(call.autoAnswerError)
          : t("Automatic answer did not complete. Use the call controls or the Opens webphone.")) : "");
    callError.title = callError.textContent;
    dial.disabled = busy || !state?.extension || state.onCall || !!call || digits < 3 || digits > 20;
  }

  function setFeedback(text: string, kind = "") {
    message.textContent = text;
    message.dataset.kind = kind;
    message.title = kind === "error" ? text : "";
  }

  async function run(operation: (current: () => boolean) => Promise<void>, pending: string) {
    if (!active || busy) return;
    const revision = generation;
    const current = () => active && generation === revision;
    dialFeedback = null;
    busy = true;
    holdOpen(true);
    update();
    setFeedback(pending);
    try {
      await operation(current);
    } catch (error) {
      if (current()) setFeedback(opensError(error), "error");
    } finally {
      busy = false;
      if (current()) holdOpen(editing);
      update();
      if (active && revision !== generation) void readStatus();
    }
  }

  function readStatus() {
    return run(async (current) => {
      try {
        const next = await readOpensState();
        if (current()) {
          paintState(next);
          setFeedback("");
        }
      } catch (error) {
        if (current()) paintState(null);
        throw error;
      }
    }, t("Reading Opens status…"));
  }

  function changePause(end = false) {
    const alreadyPaused = OpensPause.current !== null;
    if (!state || (end ? !alreadyPaused : pause.disabled)) return;
    const selected = reason.value;
    void run(async (current) => {
      try {
        await changeOpensPause(end ? null : selected, alreadyPaused);
      } catch (error) {
        if (current()) {
          try {
            const next = await readOpensState();
            if (current()) paintState(next);
          } catch {
            if (current()) paintState(null);
          }
        }
        throw error;
      }
      if (!current()) return;
      const next = await readOpensState();
      if (current()) {
        paintState(next);
        setFeedback("");
      }
    }, t("Updating Opens pause…"));
  }

  dialForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (dial.disabled || !state?.extension) return;
    const destination = number.value;
    const from = state.extension;
    void run(async (current) => {
      const id = await Bridge.opensDial(destination, from);
      if (current()) {
        if (number.value === destination) number.value = "";
        if (id) {
          dialFeedback = { id, extension: from };
          setFeedback(t("Waiting for extension {0} to answer.", { 0: from }));
        } else {
          setFeedback(t("Opens accepted the dial request. Check the webphone."), "error");
        }
      }
    }, t("Originating call…"));
  });
  number.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat && !dial.disabled) dialForm.requestSubmit(dial);
  });
  number.addEventListener("input", update);
  reason.addEventListener("change", update);

  function startEditing() {
    if (!active || editing) return;
    editing = true;
    holdOpen(true);
    keyboard(true);
  }
  for (const field of [number, reason]) {
    field.addEventListener("pointerdown", startEditing);
    field.addEventListener("focus", startEditing);
    field.addEventListener("blur", () => {
      editing = false;
      holdOpen(active && busy);
      keyboard(false);
    });
  }

  State.subscribe(() => {
    const visible = State.visibleOverviewPanel === "opens" && !State.paused;
    if (visible === active) {
      if (active && (syncedCall !== OpensCalls.call || syncedPending !== OpensCalls.pending ||
          syncedError !== OpensCalls.error || syncedPause !== OpensPause.current)) update();
      return;
    }
    active = visible;
    generation++;
    if (active) {
      update();
      void readStatus();
    } else {
      syncPauseTimer();
      if (editing) {
        editing = false;
        keyboard(false);
      }
      holdOpen(false);
    }
  });
  document.addEventListener?.("visibilitychange", syncPauseTimer);

  update();
  return { el, syncPauseTimer };
}
