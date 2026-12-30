import { Bridge, IS_TAURI, onEvent } from "../core/bridge";
import { OPENS_SIP_CALLBACK_TIMEOUT_MS, opensError, opensSipCallbackTimeout, type OpensCall, type OpensCallAction, type OpensSipState, type OpensState } from "../core/opens";
import { OpensSip } from "../core/opens-sip";
import { Sound } from "../core/sound";
import { State } from "../core/state";

type PauseSnapshot = { name: string | null; startedAt: number };
type PauseStatus = Pick<OpensState, "paused" | "pauseName" | "pauseStartedAt">;

export const OpensPause = { current: null as PauseSnapshot | null };

const COMPACT_REFRESH_GAP_MS = 60_000;
let pauseRevision = 0;
let readingStatus: { revision: number; result: Promise<OpensState | null> } | null = null;
let lastStatusCheck = -Infinity;
let pauseAuthUnavailable = false;

function setPauseSnapshot(next: PauseSnapshot | null) {
  const previous = OpensPause.current;
  if (previous?.name === next?.name && previous?.startedAt === next?.startedAt) return;
  OpensPause.current = next;
  State.notify();
}

function applyPauseStatus(status: PauseStatus) {
  if (!status.paused) {
    setPauseSnapshot(null);
    return;
  }
  const previous = OpensPause.current;
  const name = status.pauseName?.trim() || null;
  const changedReason = name && previous?.name && name.toLocaleLowerCase("pt-BR") !== previous.name.toLocaleLowerCase("pt-BR");
  const observedAt = Date.now();
  const start = status.pauseStartedAt;
  const apiStart = typeof start === "number" && Number.isFinite(start) && start > 0 && start <= observedAt + 60_000 ? start : null;
  setPauseSnapshot({
    name: name ?? previous?.name ?? null,
    startedAt: apiStart ?? (changedReason ? observedAt : previous?.startedAt ?? observedAt),
  });
}

function resetPauseStatus(authUnavailable = false) {
  pauseRevision++;
  lastStatusCheck = -Infinity;
  pauseAuthUnavailable = authUnavailable;
  setPauseSnapshot(null);
}

export function readOpensState(): Promise<OpensState | null> {
  if (!State.settings.opensEnabled) return Promise.resolve(null);
  const revision = pauseRevision;
  if (readingStatus?.revision === revision) return readingStatus.result;
  lastStatusCheck = performance.now();
  const result = Bridge.opensGetState().then((state) => {
    if (pauseRevision !== revision || !State.settings.opensEnabled) return null;
    pauseAuthUnavailable = false;
    applyPauseStatus(state);
    return state;
  }, (error: unknown) => {
    if (pauseRevision !== revision || !State.settings.opensEnabled) return null;
    if (error === "missingCredential" || error === "loginRejected" || error === "sessionExpired" ||
        error === "tokenRequired" || error === "disabled") {
      pauseAuthUnavailable = true;
      setPauseSnapshot(null);
    }
    throw error;
  }).finally(() => {
    if (readingStatus?.revision === revision) readingStatus = null;
  });
  readingStatus = { revision, result };
  return result;
}

export async function changeOpensPause(name: string | null, alreadyPaused: boolean) {
  const revision = pauseRevision;
  if (name === null) await Bridge.opensUnpause();
  else await Bridge.opensSetPause(name, alreadyPaused);
  if (pauseRevision !== revision || !State.settings.opensEnabled) return;
  pauseRevision++;
  lastStatusCheck = performance.now();
  pauseAuthUnavailable = false;
  applyPauseStatus({ paused: name !== null, pauseName: name });
}

function refreshPauseStatus() {
  if (State.settings.opensEnabled && !State.paused && !pauseAuthUnavailable) {
    void readOpensState().catch(() => {});
  }
}

function registerPauseStatusHandlers() {
  let enabled = State.settings.opensEnabled;
  let paused = State.paused;
  let compact = State.mode === "compact";
  State.subscribe(() => {
    const enabling = !enabled && State.settings.opensEnabled;
    const disabling = enabled && !State.settings.opensEnabled;
    const resuming = paused && !State.paused;
    const enteringCompact = !compact && State.mode === "compact";
    enabled = State.settings.opensEnabled;
    paused = State.paused;
    compact = State.mode === "compact";
    if (disabling) resetPauseStatus();
    if (enabling || resuming || (enteringCompact && performance.now() - lastStatusCheck >= COMPACT_REFRESH_GAP_MS)) {
      refreshPauseStatus();
    }
  });
  void onEvent<boolean>("opens-credential-changed", (stored) => {
    resetPauseStatus(!stored);
    if (stored) refreshPauseStatus();
  });
  refreshPauseStatus();
}

export const OpensCalls = {
  call: null as OpensCall | null,
  pending: false,
  error: "",
  sipRegistration: "off" as OpensSipState["registration"],
  sipError: "",
  centralBusy: false,
  dialing: false,
};

let sipRevision = 0;
let dialRequest = false;
let dialWait: { timer: number; extension: string } | null = null;
let socketEvent = 0;
const PEER_STATUS_MAX_AGE_MS = 60_000;
const peerStatuses = new Map<string, { online: boolean; receivedAt: number }>();

function usesSip() {
  return State.settings.opensPhoneMode === "sip";
}

export function logOpensDial(message: string) {
  const line = `[opens-discagem] ${message}`;
  console.debug(line);
  void Bridge.log(line);
}

export function opensDialErrorCode(error: unknown): string {
  switch (error) {
    case "unavailable": case "disabled": case "missingCredential": case "invalidCredential":
    case "credentialStore": case "loginRejected": case "tokenRequired": case "sessionExpired":
    case "invalidResponse": case "rateLimited": case "requestRejected": case "missingExtension":
    case "invalidNumber": case "dialUnconfirmed": case "callChanged": case "callControl":
    case "callInputBlocked": case "callInputUnconfirmed": case "openPhone":
    case "sipMissingCredential": case "sipInvalidServer": case "sipMicrophoneConsent":
    case "sipRegistrationTimeout": case "sipRegistrationRejected": case "sipRegistrationFailed":
    case "sipMicrophoneUnavailable": case "sipAutoAnswerTimeout": case "sipCallFailed":
      return error;
  }
  if (error && typeof error === "object" && "dialHttp" in error) {
    const reply = error.dialHttp;
    if (reply && typeof reply === "object" && "status" in reply && typeof reply.status === "number" &&
        Number.isInteger(reply.status) && reply.status >= 100 && reply.status <= 599) return `http_${reply.status}`;
  }
  return "erro_inesperado";
}

function applyCall(call: OpensCall | null, alert: boolean) {
  const newRing = call?.phase === "ringing" && !call.answerRequested &&
    (OpensCalls.call?.id !== call.id || OpensCalls.call.phase !== "ringing");
  if (OpensCalls.call?.id !== call?.id || OpensCalls.call?.phase !== call?.phase) OpensCalls.error = "";
  OpensCalls.call = call;
  State.notify();
  if (alert && newRing && State.settings.opensEnabled && State.settings.soundEnabled &&
      !State.paused && !State.muteGameNotifications) Sound.play("pop");
}

function clearDialWait() {
  if (dialWait) window.clearTimeout(dialWait.timer);
  dialWait = null;
  OpensCalls.dialing = dialRequest;
}

const sip = new OpensSip((state) => {
  if (!usesSip()) return;
  OpensCalls.sipRegistration = state.registration;
  OpensCalls.sipError = state.error ? opensError(state.error) : "";
  if ((state.call?.phase === "dialing" && state.call.answerRequested) ||
      (!state.call && OpensCalls.call?.phase === "dialing")) clearDialWait();
  applyCall(state.call, true);
}, {
  onTrace: logOpensDial,
  onAnswerError(diagnostic) {
    logOpensDial(`falha no atendimento ${diagnostic}`);
  },
});

async function readWebphoneSnapshot() {
  const revision = socketEvent;
  const call = await Bridge.opensCallState();
  if (!usesSip() && socketEvent === revision) applyCall(call, false);
}

export async function refreshOpensSip() {
  const revision = ++sipRevision;
  clearDialWait();
  peerStatuses.clear();
  sip.configure(null);
  if (!usesSip()) {
    OpensCalls.sipError = "";
    OpensCalls.sipRegistration = "off";
    OpensCalls.centralBusy = false;
    applyCall(null, false);
    await readWebphoneSnapshot();
    return;
  }
  if (!State.settings.opensEnabled || State.paused) return;
  OpensCalls.sipRegistration = "connecting";
  State.notify();
  try {
    const config = await Bridge.opensSipConfig();
    if (revision === sipRevision) sip.configure(config);
  } catch (error) {
    logOpensDial(`falha fase=configuracao_sip motivo=${opensDialErrorCode(error)}`);
    if (revision !== sipRevision) return;
    OpensCalls.sipRegistration = "registrationFailed";
    OpensCalls.sipError = opensError(error);
    State.notify();
  }
}

export async function dialOpens(to: string, from: string, channel?: "PJSIP") {
  const input = to.trim();
  const prefix = /^(PJSIP|SIP)\s*[/／]\s*/i.exec(input);
  const technology = channel ?? prefix?.[1].toUpperCase();
  const destination = technology ? `${technology}/${input.slice(prefix?.[0].length ?? 0)}` : input;
  const mode = State.settings.opensPhoneMode;
  if (mode === "webphone") {
    logOpensDial("fase=click_to_call modo=webphone resultado=enviando");
    try {
      return { id: await Bridge.opensDial(destination, from, mode), extension: from, mode };
    } catch (error) {
      logOpensDial(`falha fase=click_to_call modo=webphone motivo=${opensDialErrorCode(error)}`);
      throw error;
    }
  }
  const blocked = OpensCalls.call ? "sessao_existente"
    : OpensCalls.centralBusy ? "central_ocupada" : OpensCalls.dialing ? "discagem_em_andamento" : null;
  if (blocked) {
    logOpensDial(`fase=validacao_sip resultado=bloqueado motivo=${blocked}`);
    throw "callChanged";
  }
  const revision = sipRevision;
  OpensCalls.error = "";
  dialRequest = OpensCalls.dialing = true;
  State.notify();
  let expired = false;
  let stage = "registro_sip";
  try {
    const registerStarted = performance.now();
    const peer = peerStatuses.get(sip.extension ?? from);
    const central = !peer ? "sem_confirmacao" : registerStarted - peer.receivedAt >= PEER_STATUS_MAX_AGE_MS
      ? "status_antigo" : peer.online ? "online" : "offline";
    const registered = sip.registered;
    const forceRegistration = central !== "online";
    const reuse = registered && !forceRegistration;
    if (!reuse) logOpensDial(`fase=registro_sip resultado=${registered ? "refazendo" : "aguardando"} central=${central}`);
    const extension = await sip.prepareDial(forceRegistration);
    logOpensDial(`fase=registro_sip resultado=${reuse ? "reutilizado" : "confirmado"} central=${central} tempo_ms=${Math.round(performance.now() - registerStarted)}`);
    stage = "validacao_sip";
    if (revision !== sipRevision || OpensCalls.call || OpensCalls.centralBusy) throw "callChanged";
    const number = sip.beginDialCallback(destination);
    const timer = window.setTimeout(() => {
      expired = true;
      clearDialWait();
      sip.cancelDialCallback();
      logOpensDial(`fase=retorno_sip resultado=prazo_esgotado registro=${OpensCalls.sipRegistration}`);
      if (!dialRequest && !OpensCalls.call) OpensCalls.error = opensSipCallbackTimeout(OpensCalls.sipRegistration);
      State.notify();
    }, OPENS_SIP_CALLBACK_TIMEOUT_MS);
    dialWait = { timer, extension };
    stage = "click_to_call";
    logOpensDial(`fase=click_to_call modo=sip resultado=enviando canal_solicitado=${technology ?? "automatico"} digitos=${number.length} zero_inicial=${number.startsWith("0")}`);
    const id = await Bridge.opensDial(destination, extension, mode);
    if (!id) throw "dialUnconfirmed";
    logOpensDial("fase=click_to_call modo=sip resultado=confirmado");
    if (revision === sipRevision) {
      if (expired && !OpensCalls.call) OpensCalls.error = opensSipCallbackTimeout(OpensCalls.sipRegistration);
      else if (dialWait?.timer === timer) sip.confirmDialCallback();
    }
    return { id, extension, mode };
  } catch (error) {
    logOpensDial(`falha fase=${stage} modo=sip motivo=${opensDialErrorCode(error)}`);
    if (revision === sipRevision) {
      clearDialWait();
      sip.cancelDialCallback();
    }
    throw error;
  } finally {
    dialRequest = false;
    OpensCalls.dialing = dialWait !== null;
    State.notify();
  }
}

export async function actOnOpensCall(action: OpensCallAction) {
  const call = OpensCalls.call;
  if (OpensCalls.pending || !State.settings.opensEnabled) return false;
  if (action === "answer" && (!call || call.answerRequested ||
      (call.phase !== "ringing" && !(call.phase === "dialing" && call.callbackExtension)))) return false;
  if (action === "decline" && call?.phase !== "ringing") return false;
  if (action === "survey" && call && call.phase !== "active") return false;
  if (action === "mute" && (!usesSip() || call?.phase !== "active")) return false;
  OpensCalls.pending = true;
  OpensCalls.error = "";
  State.notify();
  try {
    if (usesSip()) await sip.act(action, call?.id);
    else await Bridge.opensCallAction(action, call?.id);
    return true;
  } catch (error) {
    if (action === "answer") logOpensDial(`falha fase=atendimento_manual motivo=${opensDialErrorCode(error)}`);
    if (OpensCalls.call?.id === call?.id) OpensCalls.error = opensError(error);
    return false;
  } finally {
    OpensCalls.pending = false;
    State.notify();
  }
}

export async function registerOpensCallHandlers() {
  if (!IS_TAURI || State.os !== "windows") return;
  registerPauseStatusHandlers();
  const profile = () => {
    const { opensEnabled, opensPhoneMode, opensExtension, opensSipDomain, opensSipWsUrl, opensSipMicrophone } = State.settings;
    return JSON.stringify([opensEnabled, State.paused, opensPhoneMode, opensExtension, opensSipDomain, opensSipWsUrl, opensSipMicrophone]);
  };
  let previous = profile();
  State.subscribe(() => {
    const next = profile();
    if (previous === next) return;
    previous = next;
    void refreshOpensSip();
  });
  await Promise.all([
    onEvent<OpensCall | null>("opens-call-state", (call) => {
      socketEvent++;
      if (!usesSip()) applyCall(call, true);
      else {
        // The central's state is supplementary. Only RTCSession drives local controls.
        OpensCalls.centralBusy = call?.phase === "active";
        State.notify();
      }
    }),
    onEvent<{ extension: string; online: boolean }>("opens-sip-peer-status", ({ extension, online }) => {
      if (usesSip()) peerStatuses.set(extension, { online, receivedAt: performance.now() });
    }),
    onEvent<{ extension: string; message: string | null }>("opens-dial-failed", ({ extension, message }) => {
      if (!usesSip() || !dialWait || dialWait.extension !== extension) return;
      clearDialWait();
      sip.cancelDialCallback();
      OpensCalls.error = message || "A central da Opens informou uma falha na discagem.";
      logOpensDial("fase=retorno_sip resultado=falha_na_central");
      State.notify();
    }),
    onEvent("opens-sip-credential-changed", () => { if (usesSip()) void refreshOpensSip(); }),
    onEvent("opens-credential-changed", () => {
      if (usesSip() && !State.settings.opensExtension && !OpensCalls.call) void refreshOpensSip();
    }),
  ]);
  window.addEventListener("pagehide", () => {
    sipRevision++;
    clearDialWait();
    peerStatuses.clear();
    sip.configure(null);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refreshOpensSip();
  });
  await refreshOpensSip();
}
