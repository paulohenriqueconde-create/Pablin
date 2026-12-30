import assert from "node:assert/strict";
import { test } from "node:test";
import { GoogleAccountState } from "../src/core/google-account.ts";
import { internals } from "./tauri.mjs";

const profile = {
  authenticated: true,
  email: "conta@example.test",
  name: "Conta Pablin",
  picture: "https://lh3.googleusercontent.com/a/conta",
};

test("restores the profile and clears it after logout", async (t) => {
  const commands = [];
  t.mock.method(internals, "invoke", async (command) => {
    commands.push(command);
    if (command === "google_session_status") return profile;
    if (command === "google_logout") return null;
    throw new Error(`Unexpected command: ${command}`);
  });
  const account = new GoogleAccountState();

  await account.restore();
  assert.equal(account.current.kind, "autenticado");
  assert.equal(account.current.profile.email, profile.email);

  await account.logout();
  assert.equal(account.current.kind, "desconectado");
  assert.deepEqual(commands, ["google_session_status", "google_logout"]);
});

test("a delayed OAuth response cannot restore a cancelled login", async (t) => {
  let finishLogin;
  const loginResult = new Promise((resolve) => { finishLogin = resolve; });
  let cancelled = false;
  t.mock.method(internals, "invoke", async (command) => {
    if (command === "google_login") return loginResult;
    if (command === "google_logout") {
      cancelled = true;
      return null;
    }
    throw new Error(`Unexpected command: ${command}`);
  });
  const account = new GoogleAccountState();

  const login = account.login();
  assert.equal(account.current.kind, "aguardando_navegador");
  await account.logout();
  assert.equal(cancelled, true);
  assert.equal(account.current.kind, "desconectado");
  assert.match(account.current.message, /cancelado/i);

  finishLogin(profile);
  await login;
  assert.equal(account.current.kind, "desconectado");
});

test("reports backend OAuth timeout in Portuguese and allows a new attempt", async (t) => {
  let attempts = 0;
  t.mock.method(internals, "invoke", async (command) => {
    assert.equal(command, "google_login");
    if (++attempts === 1) throw "O tempo para autorizar o Pablin no Google expirou. Tente novamente.";
    return profile;
  });
  const account = new GoogleAccountState();

  await account.login();
  assert.equal(account.current.kind, "erro");
  assert.match(account.current.message, /expirou/i);

  await account.login();
  assert.equal(account.current.kind, "autenticado");
});
