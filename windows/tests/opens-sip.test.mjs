import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpensSip } from "../src/core/opens-sip.ts";
import { opensSipCallbackTimeout } from "../src/core/opens";
import { installFakeDom } from "./fakedom.mjs";
import { emit } from "./tauri.mjs";

const config = {
  extension: "245", password: "test-only", domain: "cl4750sr2.sip.opens.com.br",
  wsUrl: "wss://cl4750sr2.sip.opens.com.br:8089/ws", microphone: true,
};
const flush = () => new Promise(setImmediate);
const sessionStatus = { STATUS_WAITING_FOR_ANSWER: 4, STATUS_ANSWERED: 5, STATUS_WAITING_FOR_ACK: 6, STATUS_TERMINATED: 8, STATUS_CONFIRMED: 9 };

function waitingSession(props = {}) {
  return Object.assign(new EventEmitter(), {
    C: sessionStatus,
    direction: "incoming",
    status: sessionStatus.STATUS_WAITING_FOR_ANSWER,
    isEnded() { return this.status === sessionStatus.STATUS_TERMINATED; },
  }, props);
}

function fixture(getMicrophone = () => Promise.resolve({ getTracks: () => [] })) {
  const agents = [];
  const updates = [];
  const errors = [];
  const traces = [];
  class UA extends EventEmitter {
    constructor(options) { super(); this.options = options; agents.push(this); }
    start() { this.connected = true; }
    stop() { this.stopped = true; this.connected = false; }
    isConnected() { return !!this.connected; }
    isRegistered() { return !!this.registered; }
    emit(event, ...args) {
      if (event === "registered") this.registered = true;
      if (event === "unregistered" || event === "disconnected") this.registered = false;
      if (event === "disconnected") this.connected = false;
      return super.emit(event, ...args);
    }
  }
  const engine = new OpensSip((state) => updates.push(state), {
    load: async () => ({
      UA, WebSocketInterface: class {
        constructor(url) { this.url = url; }
      },
    }),
    getMicrophone,
    onTrace: (line) => traces.push(line),
    onAnswerError: (line) => errors.push(line),
  });
  return { engine, agents, updates, errors, traces };
}

test("dial reuses the active REGISTER and leaves the UA connected", async () => {
  const { engine, agents } = fixture();
  engine.configure(config);
  await flush();
  agents[0].emit("registered");
  await flush();
  assert.equal(await engine.prepareDial(), "245");
  assert.equal(await engine.prepareDial(), "245");
  assert.equal(agents.length, 1);
  assert.equal(agents[0].stopped, undefined);
  engine.configure(null);
});

test("dial waits for an in-flight REGISTER on the same UA", async () => {
  const { engine, agents } = fixture();
  engine.configure(config);
  await flush();
  const dial = engine.prepareDial();
  await flush();
  assert.equal(agents.length, 1);
  agents[0].emit("registered");
  assert.equal(await dial, "245");
  engine.configure(null);
});

test("a forced dial registration replaces an active UA and waits for its REGISTER", async () => {
  const { engine, agents } = fixture();
  engine.configure(config);
  await flush();
  const old = agents[0];
  old.emit("registered");
  let finished = false;
  const dial = engine.prepareDial(true).then((extension) => { finished = true; return extension; });
  await flush();
  assert.equal(old.stopped, true);
  old.emit("registered");
  await flush();
  assert.equal(finished, false);
  agents[1].emit("registered");
  assert.equal(await dial, "245");
  engine.configure(null);
});

test("dial waits for a usable REGISTER after a disconnected UA and ignores its stale events", async () => {
  const { engine, agents } = fixture();
  engine.configure(config);
  await flush();
  const old = agents[0];
  old.emit("registered");
  old.emit("disconnected");
  await flush();
  let ready = false;
  const dial = engine.prepareDial().then((extension) => { ready = true; return extension; });
  await flush();
  assert.equal(old.stopped, true);
  old.emit("registered");
  await flush();
  assert.equal(ready, false);
  assert.equal(agents[1].options.uri, "sip:245@cl4750sr2.sip.opens.com.br");
  agents[1].emit("registered");
  assert.equal(await dial, "245");
  engine.configure(null);
});

test("a cstate failure abandons the matching dial window immediately, even before HTTP returns", async (context) => {
  const { State } = await import("../src/core/state.ts");
  const { Bridge } = await import("../src/core/bridge.ts");
  const { OpensCalls, dialOpens, registerOpensCallHandlers } = await import("../src/island/opens.ts");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  context.mock.method(performance, "now", () => now);
  const oldOs = State.os;
  const oldSettings = State.settings;
  const oldAddEventListener = window.addEventListener;
  const oldWindowState = { mode: State.mode, view: State.view, overviewPanel: State.overviewPanel };
  const oldDocument = globalThis.document;
  const oldAnimationFrame = globalThis.requestAnimationFrame;
  State.os = "windows";
  State.settings = { ...oldSettings, opensEnabled: true, opensPhoneMode: "sip", opensExtension: "9012" };
  window.addEventListener = () => {};
  context.mock.method(Bridge, "opensGetState", async () => ({ paused: false, extension: "9012", pauses: [], onCall: false }));
  context.mock.method(Bridge, "opensSipConfig", async () => null);
  const prepare = context.mock.method(OpensSip.prototype, "prepareDial", async () => "9012");
  const confirm = context.mock.method(OpensSip.prototype, "confirmDialCallback", () => {});
  let complete;
  const request = context.mock.method(Bridge, "opensDial", () => new Promise((resolve) => { complete = resolve; }));
  try {
    await registerOpensCallHandlers();
    emit("opens-sip-peer-status", { extension: "9013", online: true });
    const pending = dialOpens("34999938209", "9012");
    await flush();
    assert.deepEqual(prepare.mock.calls[0].arguments, [true]);
    emit("opens-dial-failed", { extension: "9013", message: "Outro ramal" });
    assert.equal(OpensCalls.error, "");
    emit("opens-dial-failed", { extension: "9012", message: "Nenhuma rota encontrada." });
    assert.equal(OpensCalls.error, "Nenhuma rota encontrada.");
    context.mock.timers.tick(12_000);
    complete("PJSIP/9012");
    await pending;
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(OpensCalls.dialing, false);
    assert.equal(OpensCalls.error, "Nenhuma rota encontrada.");

    emit("opens-sip-peer-status", { extension: "9012", online: true });
    const next = dialOpens(" pJsip / 0 (34) 99993-8209 ", "9012");
    await flush();
    assert.deepEqual(prepare.mock.calls[1].arguments, [false]);
    complete("PJSIP/9012");
    await next;
    assert.deepEqual(request.mock.calls[1].arguments, ["PJSIP/0 (34) 99993-8209", "9012", "sip"]);
    assert.equal(OpensCalls.dialing, true);
    emit("opens-dial-failed", { extension: "9012", message: "Rota indisponível." });
    assert.equal(OpensCalls.dialing, false);
    context.mock.timers.tick(12_000);
    assert.equal(OpensCalls.error, "Rota indisponível.");

    now += 60_001;
    installFakeDom();
    const { buildOpensCard } = await import("../src/views/opens.ts");
    const { el } = buildOpensCard(() => {}, () => {});
    Object.assign(State, { mode: "expanded", view: "overview", overviewPanel: "opens" });
    State.notify();
    await flush();
    const input = el.find("INPUT")[0];
    const channel = el.find(".opens-dial-channel")[0];
    assert.equal(input.getAttribute("type"), "text");
    assert.equal(channel.hidden, false);
    input.value = "034999938209";
    channel.value = "PJSIP";
    input.fire("input");
    el.find("FORM")[0].fire("submit");
    await flush();
    assert.deepEqual(prepare.mock.calls[2].arguments, [true]);
    assert.deepEqual(request.mock.calls[2].arguments, ["PJSIP/034999938209", "9012", "sip"]);
    complete("PJSIP/9012");
    await flush();
    emit("opens-dial-failed", { extension: "9012", message: null });

    emit("opens-sip-peer-status", { extension: "9012", online: false });
    const offline = dialOpens("034999938209", "9012");
    await flush();
    assert.deepEqual(prepare.mock.calls[3].arguments, [true]);
    complete("PJSIP/9012");
    await offline;
    emit("opens-dial-failed", { extension: "9012", message: null });
  } finally {
    State.os = oldOs;
    State.settings = oldSettings;
    Object.assign(State, oldWindowState);
    window.addEventListener = oldAddEventListener;
    globalThis.document = oldDocument;
    globalThis.requestAnimationFrame = oldAnimationFrame;
  }
});

test("dial normalization preserves leading zeros and every digit of the area code", () => {
  const { engine } = fixture();
  assert.equal(engine.beginDialCallback("0 (34) 99993-8209"), "034999938209");
  assert.equal(engine.beginDialCallback("00 55 (34) 99993-8209"), "005534999938209");
});

test("a REGISTER timeout blocks dialing after four seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine } = fixture();
  engine.configure(config);
  const result = assert.rejects(engine.prepareDial(), (error) => error === "sipRegistrationTimeout");
  await flush();
  context.mock.timers.tick(4000);
  await result;
  engine.configure(null);
});

test("an ambiguous incoming call stays manual; a second call gets 486", async () => {
  const { engine, agents, updates } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  const session = waitingSession({
    remote_identity: { uri: { user: "0123" } },
    answer() { this.answered = true; },
    terminate(options) { this.terminated = options; this.emit("ended"); },
    mute() { this.emit("muted", { audio: true }); },
  });
  const other = { terminate(options) { this.terminated = options; } };
  agent.emit("newRTCSession", { originator: "remote", session });
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(session.answered, undefined);
  agent.emit("newRTCSession", { originator: "remote", session: other });
  assert.equal(other.terminated.status_code, 486);
  const id = updates.at(-1).call.id;
  await engine.act("answer", id);
  assert.equal(session.answered, true);
  session.emit("accepted");
  await engine.act("mute", id);
  assert.equal(updates.at(-1).call.muted, true);
  await engine.act("hangup", id);
  assert.equal(updates.at(-1).call, null);
  engine.configure(null);
});

test("a microphone stream arriving after hangup has all tracks released", async () => {
  let finishMicrophone;
  const { engine, agents, updates } = fixture(() => new Promise((resolve) => { finishMicrophone = resolve; }));
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  const session = waitingSession({
    answer() { assert.fail("the old session must not get the microphone"); },
  });
  agent.emit("newRTCSession", { originator: "remote", session });
  const result = assert.rejects(engine.act("answer", updates.at(-1).call.id), (error) => error === "callChanged");
  session.emit("ended");
  let stopped = false;
  finishMicrophone({ getTracks: () => [{ stop() { stopped = true; } }] });
  await result;
  assert.equal(stopped, true);
  engine.configure(null);
});

test("closing a call clears its ICE deadlines before they can complete negotiation", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, agents } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  const session = new EventEmitter();
  agent.emit("newRTCSession", { originator: "remote", session });
  session.emit("icecandidate", { ready: () => assert.fail("the call already ended") });
  session.emit("ended");
  context.mock.timers.tick(2500);
  engine.configure(null);
});

function offer(agent, remote_identity, props = {}) {
  const session = waitingSession({
    remote_identity,
    answers: 0,
    answer() { this.answers++; },
    ...props,
  });
  agent.emit("newRTCSession", { originator: "remote", session });
  return session;
}

test("an early click-to-call INVITE stays dialing and answers once the API confirms", async () => {
  const { engine, agents, updates, traces } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  assert.equal(engine.beginDialCallback("(34) 99993-8209"), "34999938209");
  const session = offer(agent, { display_name: "+55 (34) 99993-8209", uri: { user: "245" } });
  assert.equal(updates.at(-1).call.phase, "dialing");
  assert.equal(updates.at(-1).call.label, "34999938209");
  assert.equal(session.answers, 0);
  assert.ok(updates.every(({ call }) => call?.phase !== "ringing"));
  engine.confirmDialCallback();
  engine.confirmDialCallback();
  await flush();
  assert.equal(session.answers, 1);
  assert.ok(traces.some((line) => line.includes("newRTCSession origem=remota tratamento=retorno")));
  assert.ok(traces.some((line) => line.includes("session.answer tentativa modo=automatico")));
  assert.ok(traces.every((line) => !line.includes("34999938209") && !line.includes("test-only")));
  session.emit("accepted");
  assert.equal(updates.at(-1).call.phase, "dialing");
  session.emit("confirmed");
  assert.equal(updates.at(-1).call.phase, "active");
  session.emit("ended");
  const later = offer(agent, { uri: { user: "34999938209" } });
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(later.answers, 0);
  engine.configure(null);
});

test("unrelated or conflicting caller IDs stay manual during click-to-call", async () => {
  const { engine, agents, updates } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  engine.beginDialCallback("34999938209");
  engine.confirmDialCallback();
  for (const remote of [
    { uri: { user: "11999938209" } },
    { display_name: "34999938209", uri: { user: "11999938209" } },
    { display_name: "Fila 34999938209", uri: { user: "245" } },
  ]) {
    const call = offer(agent, remote);
    await flush();
    assert.equal(updates.at(-1).call.phase, "ringing");
    assert.equal(call.answers, 0);
    call.emit("ended");
  }
  const callback = offer(agent, { uri: { user: "034999938209" } });
  await flush();
  assert.equal(updates.at(-1).call.phase, "dialing");
  assert.equal(callback.answers, 1);
  engine.configure(null);
});

test("rejected click-to-call leaves an early matching INVITE available for manual answer", async () => {
  const { engine, agents, updates } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  engine.beginDialCallback("34999938209");
  const session = offer(agent, { uri: { user: "5534999938209" } });
  engine.cancelDialCallback();
  engine.confirmDialCallback();
  await flush();
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(session.answers, 0);
  engine.configure(null);
});

test("an INVITE that arrives past the callback deadline stays manual", async (context) => {
  let now = 50;
  context.mock.method(performance, "now", () => now);
  const { engine, agents, updates } = fixture();
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  engine.beginDialCallback("34999938209");
  engine.confirmDialCallback();
  now += 12_000;
  const session = offer(agent, { uri: { user: "34999938209" } });
  await flush();
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(session.answers, 0);
  engine.configure(null);
});

test("a failed automatic answer falls back to manual answer without arming a second callback", async () => {
  const { engine, agents, updates } = fixture(() => Promise.reject(new Error("microphone blocked")));
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  engine.beginDialCallback("34999938209");
  engine.confirmDialCallback();
  const callback = offer(agent, { uri: { user: "34999938209" } });
  await flush();
  assert.equal(callback.answers, 0);
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(updates.at(-1).error, "sipMicrophoneUnavailable");
  callback.emit("ended");
  const later = offer(agent, { uri: { user: "34999938209" } });
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(later.answers, 0);
  engine.configure(null);
});

test("the SIP callback timeout reports a missing callback or SIP registration", () => {
  assert.match(opensSipCallbackTimeout("registered"), /retorno da discagem em 12 s/);
  assert.match(opensSipCallbackTimeout("connecting"), /sem registro SIP/);
});

async function armCallback(getMicrophone) {
  const fixtureState = fixture(getMicrophone);
  const { engine, agents } = fixtureState;
  engine.configure(config);
  await flush();
  const agent = agents[0];
  agent.emit("registered");
  engine.beginDialCallback("34999938209");
  engine.confirmDialCallback();
  return { ...fixtureState, agent };
}

test("a synchronous answer error keeps an answerable INVITE manual and logs a safe code", async () => {
  const { engine, agent, updates, errors, traces } = await armCallback();
  const session = offer(agent, { uri: { user: "34999938209" } }, {
    answer() { if (++this.answers === 1) throw new Error("fixture-secret in SIP packet"); },
  });
  await flush();
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(updates.at(-1).call.answerRequested, false);
  assert.match(errors[0], /fase=answer/);
  assert.doesNotMatch(errors[0], /fixture-secret|34999938209/);
  await engine.act("answer", updates.at(-1).call.id);
  assert.equal(session.answers, 2);
  assert.ok(traces.some((line) => line.includes("session.answer tentativa modo=manual")));
  engine.configure(null);
});

test("a session closed while requesting media is never answered or put back in the ringing UI", async () => {
  let release;
  let stopped = false;
  const { engine, agent, updates, errors } = await armCallback(() => new Promise((resolve) => { release = resolve; }));
  const session = offer(agent, { uri: { user: "34999938209" } });
  await flush();
  session.status = sessionStatus.STATUS_TERMINATED;
  release({ getTracks: () => [{ stop() { stopped = true; } }] });
  await flush();
  assert.equal(session.answers, 0);
  assert.equal(stopped, true);
  assert.equal(updates.at(-1).call, null);
  assert.match(errors[0], /fase=estado/);
  engine.configure(null);
});

test("timeout while opening the microphone restores manual controls and releases a late stream", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const captures = [];
  let stopped = false;
  const { engine, agent, updates, errors } = await armCallback(() => new Promise((resolve) => captures.push(resolve)));
  const session = offer(agent, { uri: { user: "34999938209" } });
  await flush();
  context.mock.timers.tick(3000);
  await flush();
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(updates.at(-1).call.answerRequested, false);
  assert.match(errors[0], /fase=microfone.*timeout/);
  const manual = engine.act("answer", updates.at(-1).call.id);
  captures[1]({ getTracks: () => [] });
  await manual;
  captures[0]({ getTracks: () => [{ stop() { stopped = true; } }] });
  await flush();
  assert.equal(stopped, true);
  assert.equal(session.answers, 1);
  engine.configure(null);
});

test("a synchronous error after JsSIP advances its state releases the session for the next call", async () => {
  let stopped = false;
  const { engine, agent, updates, errors } = await armCallback(() => Promise.resolve({
    getTracks: () => [{ stop() { stopped = true; } }],
  }));
  const session = offer(agent, { uri: { user: "34999938209" } }, {
    answer() { this.status = sessionStatus.STATUS_ANSWERED; throw new Error("WebRTC setup failed"); },
    terminate() { this.status = sessionStatus.STATUS_TERMINATED; },
  });
  await flush();
  assert.equal(session.status, sessionStatus.STATUS_TERMINATED);
  assert.equal(updates.at(-1).call, null);
  assert.equal(stopped, true);
  assert.match(errors[0], /fase=answer.*estado=5/);
  const later = offer(agent, { uri: { user: "34999938209" } });
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(later.answers, 0);
  engine.configure(null);
});

test("a JsSIP negotiation failure after answer is reported without reviving a terminated session", async () => {
  const { engine, agent, updates, errors } = await armCallback();
  const session = offer(agent, { uri: { user: "34999938209" } });
  await flush();
  session.status = sessionStatus.STATUS_TERMINATED;
  session.emit("failed", { cause: "WebRTC Error", message: "fixture-secret" });
  assert.equal(updates.at(-1).call, null);
  assert.match(errors[0], /fase=negociacao.*webrtc/);
  assert.doesNotMatch(errors[0], /fixture-secret/);
  engine.configure(null);
});

test("an unexpected caller identity still shows a manual incoming call", async () => {
  const { engine, agent, updates } = await armCallback();
  const session = offer(agent, { display_name: { name: "Fila" }, uri: { user: 9012 } });
  assert.equal(updates.at(-1).call.phase, "ringing");
  assert.equal(session.answers, 0);
  engine.configure(null);
});
