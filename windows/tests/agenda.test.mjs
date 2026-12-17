import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";

const item = (id, dueAt, completedAt = null) => ({ id, dueAt, completedAt, title: id, note: "" });

test("the island shows overdue reminders in due order until each is completed or snoozed", async () => {
  const { dueAgendaItems } = await import("../src/core/agenda.ts");
  const items = [item("later", 30), item("first", 10), item("second", 20), item("completed", 9, 14)];
  assert.deepEqual(dueAgendaItems(items, 20).map((entry) => entry.id), ["first", "second"]);
  const snoozed = items.map((entry) => entry.id === "first" ? { ...entry, dueAt: 40 } : entry);
  assert.deepEqual(dueAgendaItems(snoozed, 20).map((entry) => entry.id), ["second"]);
});

test("agenda entries retain the local calendar time and reject normalized invalid dates", async () => {
  const { agendaDateInput, parseAgendaDateInput } = await import("../src/core/agenda.ts");
  const local = new Date(2026, 11, 15, 9, 35, 0).getTime();
  assert.equal(agendaDateInput(local), "2026-12-15T09:35");
  assert.equal(parseAgendaDateInput("2026-12-15T09:35"), local);
  assert.equal(parseAgendaDateInput("2026-02-30T09:35"), null);
  assert.equal(parseAgendaDateInput("2026-12-15T09:35Z"), null);
});

test("opening the agenda reads pending reminders and only an explicit action completes them", async (context) => {
  const { root } = installFakeDom();
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  const { Bridge } = await import("../src/core/bridge.ts");
  const { agendaPage } = await import("../src/hub/pages/agenda.ts");
  const { setLanguage } = await import("../src/i18n/i18n.ts");
  setLanguage("pt-BR");
  const pending = item("Revisar atendimento", Date.now() - 1_000);
  const read = context.mock.method(Bridge, "agendaList", async () => [pending]);
  const complete = context.mock.method(Bridge, "agendaComplete", async () => [{ ...pending, completedAt: Date.now() }]);
  const page = root();
  const ctx = { visible: false };
  agendaPage(page, ctx);
  try {
    ctx.onVisibilityChanged();
    assert.equal(read.mock.callCount(), 0);
    ctx.visible = true;
    ctx.onVisibilityChanged();
    await new Promise(setImmediate);
    assert.match(page.textContent, /Pendentes/);
    assert.equal(complete.mock.callCount(), 0);
    page.find("BUTTON").find((button) => button.textContent === "Concluir").fire("click");
    await new Promise(setImmediate);
    assert.deepEqual(complete.mock.calls[0].arguments, [pending.id]);
    assert.match(page.textContent, /Concluídos/);
  } finally {
    ctx.onLeave();
    setLanguage("en");
  }
});

test("the island edits overdue reminders inline and releases its typing lock", async (context) => {
  installFakeDom();
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  const { Bridge } = await import("../src/core/bridge.ts");
  const { buildAgenda } = await import("../src/views/agenda.ts");
  const { setLanguage } = await import("../src/i18n/i18n.ts");
  setLanguage("pt-BR");
  let pending = item("Revisar atendimento", Date.now() - 60_000);
  context.mock.method(Bridge, "agendaList", async () => [pending]);
  const save = context.mock.method(Bridge, "agendaSave", async (entry) => {
    pending = { ...pending, ...entry };
    return [pending];
  });
  const protection = [];
  const card = buildAgenda({ compact: true, holdOpen: (on) => protection.push(on), keyboard: () => {} });
  const button = (label) => card.el.find("BUTTON").find((entry) => entry.textContent === label);
  try {
    card.sync(true);
    await new Promise(setImmediate);
    button("Editar").fire("click");
    assert.deepEqual(protection, [true]);
    card.el.find("INPUT")[0].value = "Atendimento revisado";
    card.el.find("FORM")[0].fire("submit");
    await new Promise(setImmediate);
    assert.equal(save.mock.calls[0].arguments[0].id, pending.id);
    assert.match(card.el.textContent, /Atendimento revisado/);
    assert.deepEqual(protection, [true, false]);
    button("Editar").fire("click");
    card.sync(false);
    assert.deepEqual(protection, [true, false, true, false]);
  } finally {
    card.sync(false);
    setLanguage("en");
  }
});
