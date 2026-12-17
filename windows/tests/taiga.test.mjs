import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";

const account = { id: 7, name: "Operador" };
const inQueue = { kind: "userstories", id: 10, ref: 12, status: "analysis", assignee: null };
const mine = { kind: "tasks", id: 10, ref: 12, status: "treatment", assignee: account };
const owned = { ...inQueue, id: 11, assignee: { id: 8, name: "Colega" } };

test("only cards in analysis without another owner can be claimed", async () => {
  const { canClaimTaiga } = await import("../src/core/taiga.ts");
  assert.equal(canClaimTaiga(inQueue, account), true);
  assert.equal(canClaimTaiga({ ...inQueue, assignee: account }, account), true);
  assert.equal(canClaimTaiga(owned, account), false);
  assert.equal(canClaimTaiga(mine, account), false);
});

test("queue and my cards remain separate and different kinds use different draft keys", async () => {
  const { filterTaigaCards, taigaCardKey } = await import("../src/core/taiga.ts");
  const cards = [inQueue, mine, owned];
  assert.deepEqual(filterTaigaCards(cards, "queue", account), [inQueue, owned]);
  assert.deepEqual(filterTaigaCards(cards, "mine", account), [mine]);
  assert.deepEqual(filterTaigaCards(cards, "all", account), cards);
  assert.notEqual(taigaCardKey(inQueue), taigaCardKey(mine));
});

test("the island opens a card and keeps a reply draft until the Taiga write is confirmed", async (context) => {
  installFakeDom();
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  const createElement = document.createElement;
  document.createElement = (tag) => Object.assign(createElement(tag), { blur() {} });
  const { Bridge } = await import("../src/core/bridge.ts");
  const { buildTaigaPanel } = await import("../src/views/taiga.ts");
  const { setLanguage } = await import("../src/i18n/i18n.ts");
  setLanguage("pt-BR");
  let card = { ...inQueue, title: "Falha relatada", version: 3 };
  const details = () => ({
    card, description: "Descrição recebida",
    comments: [{ author: "Colega", text: "Já verifiquei o histórico", createdAt: "" }],
    attachments: [], url: "",
  });
  context.mock.method(Bridge, "taigaAccount", async () => account);
  const other = { ...owned, ref: 13, title: "Outro card", version: 2 };
  context.mock.method(Bridge, "taigaList", async () => ({ account, cards: [card, other] }));
  context.mock.method(Bridge, "taigaDetail", async (row) => row.id === other.id
    ? { ...details(), card: other }
    : details());
  const claim = context.mock.method(Bridge, "taigaClaim", async () => {
    card = { ...card, assignee: account, status: "treatment", version: 4 };
    return { detail: details() };
  });
  let confirmed = false;
  const reply = context.mock.method(Bridge, "taigaReply", async () => {
    if (confirmed) return { detail: null };
    throw "O card foi alterado.";
  });
  const panel = buildTaigaPanel({ compact: true });
  const settle = () => new Promise(setImmediate);
  const click = (label) => panel.el.find("BUTTON").find((el) => el.textContent === label).fire("click");
  try {
    panel.sync(true);
    await settle();
    panel.el.find(".taiga-row")[0].fire("click");
    await settle();
    assert.match(panel.el.textContent, /Descrição recebida/);
    assert.match(panel.el.textContent, /Já verifiquei o histórico/);
    const reading = panel.el.find(".taiga-detail-content")[0];
    reading.scrollTop = 70;
    click("Atualizar");
    await settle();
    assert.equal(reading.scrollTop, 70);
    panel.el.find(".taiga-row")[1].fire("click");
    await settle();
    assert.equal(reading.scrollTop, 0);
    assert.match(reading.textContent, /Outro card/);
    panel.el.find(".taiga-row")[0].fire("click");
    await settle();
    click("Assumir e mover");
    await settle();
    assert.equal(claim.mock.calls[0].arguments[0].version, 3);
    assert.equal(claim.mock.calls[0].arguments[1], account.id);
    assert.match(panel.el.textContent, /Análise · Tratativa/);
    click("Responder");
    const editor = panel.el.find("TEXTAREA")[0];
    editor.value = "Vou acompanhar.";
    editor.fire("input");
    panel.el.find(".taiga-compose")[0].fire("submit");
    await settle();
    assert.deepEqual(reply.mock.calls[0].arguments, [card, account.id, "Vou acompanhar."]);
    assert.equal(editor.value, "Vou acompanhar.");
    assert.match(panel.el.textContent, /O card foi alterado/);
    confirmed = true;
    panel.el.find(".taiga-compose")[0].fire("submit");
    await settle();
    assert.equal(editor.value, "");
    assert.match(panel.el.textContent, /Devolutiva publicada no Taiga/);
    assert.equal(reply.mock.callCount(), 2);
  } finally {
    panel.sync(false);
    setLanguage("en");
  }
});
