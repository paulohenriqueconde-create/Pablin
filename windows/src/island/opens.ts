import { Bridge, IS_TAURI, onEvent } from "../core/bridge";
import { opensError, type OpensCall, type OpensCallAction, type OpensState } from "../core/opens";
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
};

export async function actOnOpensCall(action: OpensCallAction) {
  const call = OpensCalls.call;
  if (OpensCalls.pending || !State.settings.opensEnabled) return false;
  if (action === "answer" && (!call || call.answerRequested ||
      (call.phase !== "ringing" && !(call.phase === "dialing" && call.callbackExtension)))) return false;
  if (action === "decline" && call?.phase !== "ringing") return false;
  if (action === "survey" && call && call.phase !== "active") return false;
  OpensCalls.pending = true;
  OpensCalls.error = "";
  State.notify();
  try {
    await Bridge.opensCallAction(action, call?.id);
    return true;
  } catch (error) {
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
  let eventReceived = false;
  const apply = (call: OpensCall | null, alert: boolean) => {
    const newRing = call?.phase === "ringing" && !call.answerRequested &&
      (OpensCalls.call?.id !== call.id || OpensCalls.call.phase !== "ringing");
    if (OpensCalls.call?.id !== call?.id || OpensCalls.call?.phase !== call?.phase) {
      OpensCalls.error = "";
    }
    OpensCalls.call = call;
    State.notify();
    if (alert && newRing && State.settings.opensEnabled && State.settings.soundEnabled &&
        !State.paused && !State.muteGameNotifications) Sound.play("pop");
  };
  await onEvent<OpensCall | null>("opens-call-state", (call) => {
    eventReceived = true;
    apply(call, true);
  });
  const current = await Bridge.opensCallState();
  if (!eventReceived) apply(current, false);
}
