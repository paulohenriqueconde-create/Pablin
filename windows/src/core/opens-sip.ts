import type { UA } from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import type { RTCSessionEvent } from "jssip/lib/UA";
import { OPENS_SIP_CALLBACK_TIMEOUT_MS, type OpensCall, type OpensCallAction, type OpensSipConfig, type OpensSipState } from "./opens";

const REGISTER_TIMEOUT = 4_000;
const AUTO_MICROPHONE_TIMEOUT = 3_000;
const ICE_QUIET = 700;
const ICE_LIMIT = 2_500;

type OpensSipOptions = {
  load?: () => Promise<typeof import("jssip")>;
  getMicrophone?: () => Promise<MediaStream>;
  onTrace?: (message: string) => void;
  onAnswerError?: (message: string) => void;
};

function callerNumber(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return /^\+?[\d\s().-]+$/.test(text) ? text.replace(/\D/g, "") : "";
}

function sameDialNumber(a: string, b: string): boolean {
  if (a === b) return true;
  const [longer, shorter] = a.length > b.length ? [a, b] : [b, a];
  return shorter.length >= 10 && longer.endsWith(shorter) &&
    ["0", "55", "055", "0055"].includes(longer.slice(0, -shorter.length));
}

function incomingLabel(session: RTCSession): string {
  const identity = session.remote_identity;
  const label = [identity?.display_name, identity?.uri?.user]
    .find((value) => typeof value === "string" && value.trim());
  return (label ?? "Número desconhecido").slice(0, 120);
}

function canAnswer(session: RTCSession): boolean {
  return session.direction === "incoming" && session.status === session.C.STATUS_WAITING_FOR_ANSWER;
}

function negotiationError(cause: string): string {
  switch (cause) {
    case "WebRTC Error":
    case "Bad Media Description":
    case "Missing SDP":
    case "Incompatible SDP": return "webrtc";
    case "User Denied Media Access": return "microfone";
    case "Connection Error": return "conexao";
    case "No ACK": return "sem_ack";
    case "Request Timeout": return "timeout";
    default: return "falha_sip";
  }
}

export class OpensSip {
  private config: OpensSipConfig | null = null;
  private ua: UA | null = null;
  private generation = 0;
  private nextCall = 0;
  private dialCallback: { number: string; deadline: number; confirmed: boolean } | null = null;
  private session: RTCSession | null = null;
  private microphone: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  private clearIce: (() => void) | null = null;
  private registrationPending: Promise<void> | null = null;
  private cancelRegistration: (() => void) | null = null;
  private cancelMicrophone: (() => void) | null = null;
  private state: OpensSipState = { registration: "off", call: null, error: "" };
  private readonly publish: (state: OpensSipState) => void;
  private readonly load: () => Promise<typeof import("jssip")>;
  private readonly getMicrophone: () => Promise<MediaStream>;
  private readonly onTrace?: (message: string) => void;
  private readonly onAnswerError?: (message: string) => void;

  constructor(publish: (state: OpensSipState) => void, options: OpensSipOptions = {}) {
    this.publish = publish;
    this.load = options.load ?? (() => import("jssip"));
    this.getMicrophone = options.getMicrophone ?? (() => navigator.mediaDevices.getUserMedia({ audio: true, video: false }));
    this.onTrace = options.onTrace;
    this.onAnswerError = options.onAnswerError;
  }

  get registered(): boolean {
    return this.state.registration === "registered" && !!this.ua?.isConnected() && this.ua.isRegistered();
  }

  get extension(): string | undefined {
    return this.config?.extension;
  }

  configure(config: OpensSipConfig | null) {
    this.config = config;
    if (config) void this.register(config).catch(() => {});
    else {
      this.stop();
      this.patch({ registration: "off", error: "" });
    }
  }

  async prepareDial(forceRegistration = false): Promise<string> {
    const config = this.config;
    if (!config) throw "sipMissingCredential";
    if (!config.microphone) throw "sipMicrophoneConsent";
    if (this.session) throw "callChanged";
    if (this.registered) {
      // JsSIP só emite registered ao passar de não registrado para registrado.
      if (forceRegistration) await this.register(config);
    } else {
      await (this.registrationPending ?? this.register(config));
    }
    if (config !== this.config || !this.registered || this.session) throw "callChanged";
    return config.extension;
  }

  beginDialCallback(destination: string): string {
    const number = destination.replace(/\D/g, "");
    if (number.length < 3 || number.length > 20) throw "invalidNumber";
    this.dialCallback = { number, deadline: performance.now() + OPENS_SIP_CALLBACK_TIMEOUT_MS, confirmed: false };
    return number;
  }

  confirmDialCallback() {
    if (!this.dialCallback) return;
    if (performance.now() >= this.dialCallback.deadline) {
      this.cancelDialCallback();
      return;
    }
    this.dialCallback.confirmed = true;
    if (this.session && this.state.call?.phase === "dialing") {
      this.answerDialCallback(this.session, this.state.call);
    }
  }

  cancelDialCallback() {
    if (!this.dialCallback) return;
    this.dialCallback = null;
    if (this.session && this.state.call?.phase === "dialing") {
      this.patch({ call: { ...this.state.call, phase: "ringing", label: incomingLabel(this.session) } });
    }
  }

  private register(config: OpensSipConfig): Promise<void> {
    this.stop();
    const generation = this.generation;
    this.patch({ registration: "connecting", error: "" });
    const pending = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.cancelRegistration = null;
        if (error) reject(error);
        else resolve();
      };
      const fail = (error: string) => {
        if (generation !== this.generation) return;
        this.patch({ registration: "registrationFailed", error });
        finish(error);
      };
      const timeout = window.setTimeout(() => {
        fail("sipRegistrationTimeout");
        if (generation === this.generation) this.stop();
      }, REGISTER_TIMEOUT);
      this.cancelRegistration = () => finish("callChanged");
      void this.load().then(({ UA, WebSocketInterface }) => {
        if (generation !== this.generation) return;
        const ua = new UA({
          sockets: [new WebSocketInterface(config.wsUrl)],
          uri: `sip:${config.extension}@${config.domain}`,
          password: config.password,
          register: true,
        });
        this.ua = ua;
        const live = () => generation === this.generation && this.ua === ua;
        ua.on("registered", () => {
          if (!live()) return;
          this.patch({ registration: "registered", error: "" });
          finish();
        });
        ua.on("registrationFailed", ({ cause }) => {
          if (live()) fail(cause === "Authentication Error" || cause === "Rejected" ? "sipRegistrationRejected" : "sipRegistrationFailed");
        });
        ua.on("unregistered", () => {
          if (!live()) return;
          this.cancelDialCallback();
          this.patch({ registration: "off" });
          finish("sipRegistrationFailed");
        });
        ua.on("disconnected", () => {
          if (!live()) return;
          this.cancelDialCallback();
          this.patch({ registration: "connecting" });
          finish("sipRegistrationFailed");
        });
        ua.on("newRTCSession", ({ session, originator }: RTCSessionEvent) => {
          if (!live()) {
            this.onTrace?.("newRTCSession resultado=ignorado motivo=registro_anterior");
          } else if (originator === "remote") {
            this.incoming(session);
          } else {
            this.onTrace?.("newRTCSession origem=local resultado=ignorado");
          }
        });
        ua.start();
      }).catch(() => fail("sipRegistrationFailed"));
    });
    this.registrationPending = pending;
    return pending.finally(() => {
      if (this.registrationPending === pending) this.registrationPending = null;
    });
  }

  async act(action: OpensCallAction, id?: string): Promise<void> {
    const session = this.session;
    const call = this.state.call;
    if (!session || !call || call.id !== id) throw "callChanged";
    if (action === "mute" && call.phase === "active") {
      if (call.muted) session.unmute({ audio: true });
      else session.mute({ audio: true });
    } else if (action === "decline" && call.phase === "ringing") {
      session.terminate({ status_code: 486 });
    } else if (action === "hangup" && (call.phase === "active" || call.phase === "dialing")) {
      session.terminate();
    } else if (action === "answer" && call.phase === "ringing" && !call.answerRequested) {
      await this.answer(session, call);
    } else {
      throw "callChanged";
    }
  }

  private async captureMicrophone(automatic: boolean): Promise<MediaStream> {
    let abandoned = false;
    let abort!: (reason: string) => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = (reason) => { abandoned = true; reject(reason); };
    });
    const cancel = () => abort("callChanged");
    this.cancelMicrophone = cancel;
    const timeout = automatic ? window.setTimeout(() => abort("sipAutoAnswerTimeout"), AUTO_MICROPHONE_TIMEOUT) : undefined;
    try {
      const capture = new Promise<MediaStream>((resolve) => resolve(this.getMicrophone())).then((stream) => {
        if (!abandoned) return stream;
        stream.getTracks().forEach((track) => track.stop());
        throw "callChanged";
      }, () => { throw "sipMicrophoneUnavailable"; });
      return await Promise.race([capture, interrupted]);
    } finally {
      clearTimeout(timeout);
      if (this.cancelMicrophone === cancel) this.cancelMicrophone = null;
    }
  }

  private reportAnswerError(session: RTCSession, automatic: boolean, stage: string, reason: string) {
    const status = Number.isInteger(session.status) ? session.status : "indefinido";
    this.onAnswerError?.(`modo=${automatic ? "automatico" : "manual"} fase=${stage} motivo=${reason} estado=${status}`);
  }

  private async answer(session: RTCSession, call: OpensCall) {
    const automatic = call.phase === "dialing";
    let stage = "estado";
    this.patch({ error: "", call: { ...call, answerRequested: true } });
    try {
      if (!canAnswer(session)) throw "callChanged";
      stage = "microfone";
      if (!this.config?.microphone) throw "sipMicrophoneConsent";
      const microphone = await this.captureMicrophone(automatic);
      stage = "estado";
      if (session !== this.session || !canAnswer(session)) {
        microphone.getTracks().forEach((track) => track.stop());
        throw "callChanged";
      }
      this.microphone = microphone;
      stage = "answer";
      const status = Number.isInteger(session.status) ? session.status : "indefinido";
      this.onTrace?.(`session.answer tentativa modo=${automatic ? "automatico" : "manual"} estado=${status}`);
      session.answer({ mediaStream: microphone, mediaConstraints: { audio: true, video: false } });
    } catch (error) {
      const reason = error === "callChanged" || error === "sipMicrophoneConsent" ||
        error === "sipMicrophoneUnavailable" || error === "sipAutoAnswerTimeout" ? error : "sipCallFailed";
      if (session === this.session) {
        const diagnostic = reason === "sipAutoAnswerTimeout" ? "timeout"
          : reason === "callChanged" || (error instanceof Error && error.name === "INVALID_STATE_ERROR")
            ? "estado_invalido" : stage === "microfone" ? "indisponivel" : "excecao";
        this.reportAnswerError(session, automatic, stage, diagnostic);
        if (canAnswer(session)) {
          this.releaseMicrophone();
          this.patch({
            error: automatic ? reason : "",
            call: { ...call, phase: "ringing", label: incomingLabel(session), answerRequested: false },
          });
        } else if (session.status === session.C.STATUS_WAITING_FOR_ACK || session.status === session.C.STATUS_CONFIRMED) {
          this.patch({ call: { ...call, phase: "active", answerRequested: false } });
        } else {
          // JsSIP pode avançar de estado antes de lançar uma exceção de WebRTC.
          this.releaseCall();
          if (!session.isEnded()) {
            try { session.terminate(); } catch { /* A sessão pode já ter sido encerrada. */ }
          }
          this.patch({ error: automatic ? reason : "" });
        }
      } else {
        this.onTrace?.(`atendimento cancelado fase=${stage} motivo=sessao_encerrada`);
      }
      throw reason;
    }
  }

  private answerDialCallback(session: RTCSession, call: OpensCall) {
    this.dialCallback = null;
    void this.answer(session, call).catch(() => {});
  }

  private matchDialCallback(session: RTCSession) {
    const pending = this.dialCallback;
    if (!pending || performance.now() >= pending.deadline) return null;
    const identity = session.remote_identity;
    const from = callerNumber(identity?.uri?.user);
    // Um número externo no From tem prioridade sobre o nome de exibição.
    const matches = sameDialNumber(pending.number, from) ||
      (from.length < 8 && sameDialNumber(pending.number, callerNumber(identity?.display_name)));
    return matches ? pending : null;
  }

  private incoming(session: RTCSession) {
    if (this.session) {
      this.onTrace?.("newRTCSession origem=remota resultado=bloqueado motivo=sessao_existente");
      session.terminate({ status_code: 486 });
      return;
    }
    this.session = session;
    const callback = this.matchDialCallback(session);
    this.onTrace?.(`newRTCSession origem=remota tratamento=${callback ? "retorno" : "manual"}`);
    const call: OpensCall = {
      id: `sip-${++this.nextCall}`,
      phase: callback ? "dialing" : "ringing",
      label: callback?.number ?? incomingLabel(session),
    };
    const change = (patch: Partial<OpensCall>) => {
      if (this.session === session && this.state.call) this.patch({ call: { ...this.state.call, ...patch } });
    };
    const end = () => {
      if (this.session !== session) return;
      if (this.state.call?.phase === "dialing") this.dialCallback = null;
      this.releaseCall();
    };
    session.on("accepted", () => {
      if (this.state.call?.phase !== "dialing") change({ phase: "active", answerRequested: false });
    });
    session.on("confirmed", () => change({ phase: "active", answerRequested: false }));
    session.on("muted", () => change({ muted: true }));
    session.on("unmuted", () => change({ muted: false }));
    session.on("ended", (event) => {
      if (this.session !== session) return;
      const missingAck = event?.cause === "No ACK" && this.state.call?.answerRequested;
      if (missingAck) this.reportAnswerError(session, call.phase === "dialing", "negociacao", "sem_ack");
      end();
      if (missingAck) this.patch({ error: "sipCallFailed" });
    });
    session.on("failed", ({ cause }) => {
      if (this.session !== session) return;
      const failed = cause !== "Canceled" && cause !== "Rejected" && cause !== "Terminated" && cause !== "BYE";
      if (failed && this.state.call?.answerRequested) {
        this.reportAnswerError(session, call.phase === "dialing", "negociacao", negotiationError(cause));
      }
      end();
      if (failed) {
        this.patch({ error: cause === "User Denied Media Access" ? "sipMicrophoneUnavailable" : "sipCallFailed" });
      }
    });
    const attach = (pc: RTCPeerConnection) => {
      pc.addEventListener("track", ({ track, streams }) => {
        if (this.session !== session || track.kind !== "audio") return;
        const audio = this.audio ??= new Audio();
        audio.srcObject = streams[0] ?? new MediaStream([track]);
        void audio.play().catch(() => {
          if (this.session === session) this.patch({ error: "sipPlaybackBlocked" });
        });
      });
    };
    session.on("peerconnection", ({ peerconnection }) => attach(peerconnection));
    if (session.connection) attach(session.connection);
    let quiet: number | undefined;
    let cap: number | undefined;
    let settled = false;
    this.clearIce = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      settled = true;
    };
    session.on("icecandidate", (event) => {
      if (settled || this.session !== session) return;
      const finish = () => {
        this.clearIce?.();
        if (this.session === session) event.ready();
      };
      clearTimeout(quiet);
      quiet = window.setTimeout(finish, ICE_QUIET);
      cap ??= window.setTimeout(finish, ICE_LIMIT);
    });
    if (callback?.confirmed) this.answerDialCallback(session, call);
    else this.patch({ error: "", call });
  }

  private releaseMicrophone() {
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = null;
  }

  private releaseCall() {
    this.session = null;
    this.cancelMicrophone?.();
    this.clearIce?.();
    this.clearIce = null;
    this.releaseMicrophone();
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    if (this.state.call) this.patch({ call: null });
  }

  private stop() {
    this.generation++;
    this.dialCallback = null;
    this.registrationPending = null;
    this.cancelRegistration?.();
    const ua = this.ua;
    this.ua = null;
    this.releaseCall();
    ua?.stop();
  }

  private patch(patch: Partial<OpensSipState>) {
    this.state = { ...this.state, ...patch };
    this.publish(this.state);
  }
}
