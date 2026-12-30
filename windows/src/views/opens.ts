import { opensError, opensPauseElapsed, type OpensState } from "../core/opens";
import { State } from "../core/state";
import { t, tl } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";
import { actOnOpensCall, changeOpensPause, dialOpens, logOpensDial, opensDialErrorCode, OpensCalls, OpensPause, readOpensState, refreshOpensSip } from "../island/opens";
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
  let syncedSip = "";
  let surveyRequested = false;
  let dialFeedback: { id: string; extension: string } | null = null;
  let pauseTimer: number | null = null;

  const badgeLabel = h("span", { class: "opens-badge-label", "aria-live": "polite" });
  const elapsed = h("span", { class: "opens-pause-elapsed", role: "timer", hidden: true });
  const badge = h("span", { class: "opens-badge" }, badgeLabel, elapsed);
  const extension = h("span", { class: "opens-extension", "aria-live": "polite" });
  const incoming = buildOpensIncomingCall(false);
  const sipStatus = h("span", { class: "opens-extension", role: "status", hidden: true });
  const sipConnect = h("button", {
    type: "button", class: "opens-button", text: "Registrar", hidden: true,
    onclick: () => { if (!OpensCalls.call && !OpensCalls.dialing) void refreshOpensSip(); },
  });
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
  const mute = h("button", {
    type: "button", class: "opens-button", hidden: true,
    onclick: () => void actOnOpensCall("mute"),
  });
  const callError = h("div", { class: "opens-feedback", "data-kind": "error", role: "status" });
  const message = h("div", { class: "opens-feedback", role: "status" });
  const reason = h("select", {
    class: "opens-field", "aria-label": tl("Pause reason"), disabled: true,
  });
  const number = h("input", {
    type: "text", inputmode: "text", maxlength: 40, autocomplete: "off", spellcheck: "false",
    class: "opens-field", placeholder: tl("Phone number with area code…"),
    "aria-label": tl("Phone number with area code…"),
  });
  const dialChannel = h("select", {
    class: "opens-field opens-dial-channel", "aria-label": "Canal de discagem", title: "Canal de discagem", hidden: true,
  }, h("option", { value: "", text: "Auto" }), h("option", { value: "PJSIP", text: "PJSIP" }));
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
  const dialTrigger = h("span", { class: "opens-dial-trigger" }, dial);
  const dialForm = h("form", { class: "opens-row" }, number, dialChannel, dialTrigger);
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
        h("div", { class: "opens-caption" }, h("b", {}, tl("Quick dial")), sipStatus, sipConnect),
        dialForm,
        h("div", { class: "opens-row opens-dial-info" }, extension, h("div", { class: "opens-row opens-sip-actions" }, mute, hangup)),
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
    const sipMode = State.settings.opensPhoneMode === "sip";
    const call = OpensCalls.call;
    const currentPause = OpensPause.current;
    if (state && syncedCall && !call) state.onCall = false;
    const onCall = call ? call.phase === "active" : !!state?.onCall || (sipMode && OpensCalls.centralBusy);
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
    const sipDialing = sipMode && call?.phase === "dialing";
    const dialLabel = sipDialing ? `Chamando ${call.label}…`
      : state?.extension ? t("Extension: {0}", { 0: state.extension }) : t("Extension: —");
    if (extension.textContent !== dialLabel) extension.textContent = dialLabel;
    extension.title = extension.textContent;
    pause.textContent = currentPause ? t("Change pause") : t("Pause operator");
    refresh.disabled = busy;
    reason.disabled = busy || !state?.pauses.length;
    pause.disabled = reason.disabled || !reason.value ||
      currentPause?.name?.toLocaleLowerCase("pt-BR") === reason.value.trim().toLocaleLowerCase("pt-BR");
    unpause.hidden = currentPause === null;
    unpause.disabled = busy || !state;
    syncedCall = call;
    syncedPending = OpensCalls.pending;
    syncedError = OpensCalls.error;
    syncedPause = currentPause;
    syncedSip = sipSnapshot();
    sipStatus.hidden = !sipMode;
    const registration = OpensCalls.sipRegistration;
    sipStatus.textContent = { off: "SIP desconectado", connecting: "Registrando SIP…", registered: "SIP registrado", registrationFailed: "Falha no SIP" }[registration];
    sipStatus.title = sipStatus.textContent;
    sipConnect.hidden = !sipMode || !!call || registration === "connecting" || registration === "registered";
    sipConnect.disabled = OpensCalls.dialing;
    if (message.dataset.kind === "sip-wait" && (call || !OpensCalls.dialing)) setFeedback("");
    const showCallActions = call?.phase === "ringing" ||
      (call?.phase === "dialing" && !!call.callbackExtension && !!call.autoAnswerFailed);
    incoming.sync(active && showCallActions);
    survey.hidden = sipMode || !active || !onCall;
    survey.disabled = busy || OpensCalls.pending || surveyRequested;
    hangup.hidden = sipMode ? !sipDialing && call?.phase !== "active" : showCallActions || (!state?.onCall && !call);
    hangup.disabled = OpensCalls.pending;
    mute.hidden = !sipMode || call?.phase !== "active";
    mute.disabled = OpensCalls.pending;
    mute.textContent = call?.muted ? "Reativar microfone" : "Silenciar microfone";
    mute.setAttribute("aria-pressed", String(!!call?.muted));
    const sipError = sipMode ? OpensCalls.sipError : "";
    const sipFeedback = sipError && call?.phase === "ringing" ? `${sipError} Use Atender ou Recusar.` : sipError;
    callError.textContent = OpensCalls.error || sipFeedback || (call?.autoAnswerFailed
      ? (call.autoAnswerError === "callInputUnconfirmed"
        ? t("Opens did not confirm the answer. Check the webphone.")
        : call.autoAnswerError ? opensError(call.autoAnswerError)
          : t("Automatic answer did not complete. Use the call controls or the Opens webphone.")) : "");
    callError.title = callError.textContent;
    dialChannel.hidden = !sipMode;
    dialChannel.disabled = busy || OpensCalls.dialing;
    dial.disabled = dialBlockReason() !== null;
  }

  function dialBlockReason() {
    if (!active) return "cartao_inativo";
    if (busy) return "operacao_em_andamento";
    if (!state?.extension) return "sem_ramal";
    if (OpensCalls.call) return "sessao_existente";
    if (state.onCall || (State.settings.opensPhoneMode === "sip" && OpensCalls.centralBusy)) return "central_ocupada";
    if (OpensCalls.dialing) return "discagem_em_andamento";
    const digits = number.value.replace(/\D/g, "").length;
    return digits < 3 || digits > 20 ? "numero_invalido" : null;
  }

  function sipSnapshot() {
    return `${State.settings.opensPhoneMode}|${OpensCalls.sipRegistration}|${OpensCalls.sipError}|${OpensCalls.centralBusy}|${OpensCalls.dialing}`;
  }

  function setFeedback(text: string, kind = "") {
    message.textContent = text;
    message.dataset.kind = kind;
    message.title = kind === "error" ? text : "";
  }

  async function run(operation: (current: () => boolean) => Promise<void>, pending: string, dialing = false) {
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
      if (dialing) logOpensDial(`falha fase=discador motivo=${opensDialErrorCode(error)}`);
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

  dialTrigger.addEventListener("click", () => {
    if (dial.disabled) logOpensDial(`acao=ligar origem=botao resultado=bloqueado motivo=${dialBlockReason() ?? "botao_desativado"}`);
  });
  dialForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const block = dialBlockReason();
    if (block || dial.disabled || !state?.extension) {
      logOpensDial(`acao=ligar origem=formulario resultado=bloqueado motivo=${block ?? "botao_desativado"}`);
      return;
    }
    logOpensDial("acao=ligar origem=formulario resultado=validado");
    const destination = number.value;
    const from = state.extension;
    const channel = !dialChannel.hidden && dialChannel.value === "PJSIP" ? "PJSIP" : undefined;
    void run(async (current) => {
      const result = await dialOpens(destination, from, channel);
      if (current()) {
        if (number.value === destination) number.value = "";
        if (result.mode === "sip") {
          if (OpensCalls.dialing && !OpensCalls.call) setFeedback(`Aguardando o retorno no ramal ${result.extension}…`, "sip-wait");
          else setFeedback("");
        } else if (result.id) {
          dialFeedback = { id: result.id, extension: from };
          setFeedback(t("Waiting for extension {0} to answer.", { 0: from }));
        } else {
          setFeedback(t("Opens accepted the dial request. Check the webphone."), "error");
        }
      }
    }, t("Originating call…"), true);
  });
  number.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    if (event.repeat) return;
    if (dial.disabled) logOpensDial(`acao=ligar origem=teclado resultado=bloqueado motivo=${dialBlockReason() ?? "botao_desativado"}`);
    else dialForm.requestSubmit(dial);
  });
  number.addEventListener("input", update);
  reason.addEventListener("change", update);

  function startEditing() {
    if (!active || editing) return;
    editing = true;
    holdOpen(true);
    keyboard(true);
  }
  for (const field of [number, reason, dialChannel]) {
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
          syncedError !== OpensCalls.error || syncedPause !== OpensPause.current || syncedSip !== sipSnapshot())) update();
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
