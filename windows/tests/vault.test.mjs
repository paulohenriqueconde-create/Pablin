import assert from "node:assert/strict";
import { test } from "node:test";
import { VaultState } from "../src/core/vault.ts";
import { buildVaultPanel } from "../src/views/vault.ts";
import { installFakeDom } from "./fakedom.mjs";
import { internals } from "./tauri.mjs";

const note = (filename = "equipe.md", title = "Reunião") => ({
  filename, title, tags: ["equipe"], updated_at: 1760000000000, preview: "Pauta inicial",
});
const settle = () => new Promise(setImmediate);

test("edits debounce and leaving the editor flushes the newest content in order", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = [];
  let finish;
  t.mock.method(internals, "invoke", async (command, args) => {
    if (command === "vault_read_note") return "# Reunião";
    assert.equal(command, "vault_save_note");
    assert.equal(args.filename, "equipe.md");
    writes.push(args.content);
    if (writes.length === 1) await new Promise((resolve) => { finish = resolve; });
    return note();
  });
  const vault = new VaultState();

  await vault.open(note());
  vault.edit("um");
  t.mock.timers.tick(400);
  vault.edit("dois");
  t.mock.timers.tick(649);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(writes, ["dois"]);

  vault.edit("três");
  const back = vault.back();
  assert.deepEqual(writes, ["dois"]);
  finish();
  await back;
  assert.deepEqual(writes, ["dois", "três"]);
  assert.equal(vault.draft, null);
});

test("search matches accented metadata immediately and reads full Markdown on demand", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  t.mock.method(internals, "invoke", async (command, args) => {
    if (command === "vault_list_notes") return [note(), { ...note("avulsa.md", "Avulsa"), tags: [] }];
    assert.equal(command, "vault_read_note");
    reads.push(args.filename);
    return args.filename === "equipe.md" ? "Informações depois da prévia: cafeína" : "Outro texto";
  });
  const vault = new VaultState();
  vault.setVisible(true);
  await vault.refresh();
  vault.setQuery("reuniao");
  assert.deepEqual(vault.filteredNotes.map((n) => n.filename), ["equipe.md"]);
  vault.setQuery("#equi");
  t.mock.timers.tick(150);
  assert.deepEqual(reads, []);
  assert.deepEqual(vault.filteredNotes.map((n) => n.filename), ["equipe.md"]);

  vault.setQuery("cafeina #equipe");
  assert.deepEqual(vault.filteredNotes, []);
  t.mock.timers.tick(150);
  await settle();
  assert.deepEqual(reads, ["equipe.md"]);
  assert.deepEqual(vault.filteredNotes.map((n) => n.filename), ["equipe.md"]);
});

test("deleting a note cancels its debounced save", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const commands = [];
  t.mock.method(internals, "invoke", async (command, args) => {
    commands.push(command);
    assert.equal(args.filename, "equipe.md");
    if (command === "vault_read_note") return "Original";
    if (command === "vault_delete_note") return null;
    throw Error(`Unexpected command: ${command}`);
  });
  const vault = new VaultState();
  await vault.open(note());
  vault.edit("Novo texto");
  await vault.remove();
  t.mock.timers.tick(1000);
  assert.deepEqual(commands, ["vault_read_note", "vault_delete_note"]);
  assert.equal(vault.draft, null);
});

test("sync explains missing Google login and refreshes notes after a successful retry", async (t) => {
  let attempts = 0;
  const summary = { uploaded: 2, downloaded: 1, unchanged: 3, synced_at: 1760000000000 };
  t.mock.method(internals, "invoke", async (command) => {
    if (command === "vault_list_notes") return [note("recebida.md")];
    assert.equal(command, "vault_sync");
    if (++attempts === 1) throw "Entre com Google para sincronizar o Vault.";
    return summary;
  });
  const vault = new VaultState();
  await vault.sync();
  assert.equal(vault.syncState.kind, "erro");
  assert.match(vault.syncState.message, /Conta Google/);
  await vault.sync();
  assert.deepEqual(vault.syncState, { kind: "sucesso", summary });
  assert.equal(vault.notes[0].filename, "recebida.md");
});

test("the card creates Markdown, saves on leaving the tab and confirms local deletion", async (t) => {
  installFakeDom();
  let filename;
  const writes = [];
  const deletions = [];
  t.mock.method(internals, "invoke", async (command, args) => {
    if (command === "vault_list_notes") return [];
    if (command === "vault_save_note") {
      assert.match(args.filename, /^nota-[a-f0-9]{32}\.md$/);
      filename = args.filename;
      writes.push(args.content);
      return note(filename, "Planejamento");
    }
    if (command === "vault_delete_note") {
      deletions.push(args.filename);
      return null;
    }
    throw Error(`Unexpected command: ${command}`);
  });
  const panel = buildVaultPanel({ keyboard() {}, holdOpen() {} });
  const editor = panel.el.find("textarea")[0];
  editor.setSelectionRange = () => {};
  const press = (label) => panel.el.find("button").find((item) => item.textContent === label).fire("click");
  panel.sync(true);
  await settle();
  press("+ Novo card");
  panel.el.find("input").find((item) => item.getAttribute("placeholder") === "Título do card").value = "Planejamento";
  panel.el.find("form")[0].fire("submit");
  await settle();
  assert.equal(editor.value, "# Planejamento\n\n");
  assert.deepEqual(writes, ["# Planejamento\n\n"]);

  editor.value += "Rascunho";
  editor.fire("input");
  panel.sync(false);
  await settle();
  assert.deepEqual(writes, ["# Planejamento\n\n", "# Planejamento\n\nRascunho"]);
  panel.sync(true);

  press("Excluir");
  const confirmation = panel.el.find(".vault-delete")[0];
  assert.equal(confirmation.hidden, false);
  assert.match(confirmation.textContent, /ainda estiver no Google Drive/);
  assert.deepEqual(deletions, []);
  press("Excluir cópia local");
  await settle();
  assert.deepEqual(deletions, [filename]);
  assert.equal(panel.el.find(".vault-edit")[0].hidden, true);
});
