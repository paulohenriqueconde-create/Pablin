import { Bridge } from "../core/bridge";
import type { PontoAccount } from "../core/ponto";
import { h } from "../views/dom";
import { statusDot } from "./parts";

const accountErrors = new Set([
  "Não foi possível acessar as credenciais do Ponto Meu no Windows.",
  "Não foi possível falar com o Ponto Meu. Confira sua conexão.",
  "O Ponto Meu recusou o acesso. Confira o e-mail e a senha.",
  "O Ponto Meu não retornou uma sessão utilizável.",
  "Informe o e-mail e a senha do Ponto Meu.",
]);

export function pontoSection(): HTMLElement {
  const email = h("input", { id: "ponto-email", type: "email", required: true, spellcheck: "false" });
  const password = h("input", { id: "ponto-password", type: "password", required: true });
  const connect = h("button", { type: "submit", class: "primary", text: "Conectar conta" });
  const disconnect = h("button", { type: "button", text: "Desconectar", onclick: () => void removeAccount() });
  const status = h("span", { role: "status", "aria-live": "polite" });
  const error = h("div", { class: "hint", role: "alert", hidden: true });
  const connection = h("div", { class: "row" }, statusDot(false), status);
  const form = h("form", { class: "ponto-account-form", autocomplete: "off", novalidate: true },
    h("div", { class: "row" }, h("label", { for: email.id, text: "E-mail" }), email),
    h("div", { class: "row" }, h("label", { for: password.id, text: "Senha" }), password),
    h("div", { class: "row" }, connect),
  );
  const accountActions = h("div", { class: "row" }, disconnect);
  const section = h("section", { "data-anchor": "ponto.conta", lang: "pt-BR" },
    h("h2", { text: "Conta do Ponto Meu" }),
    connection,
    form,
    accountActions,
    error,
  );

  let account: PontoAccount | null = null;
  let pending = "";

  function draw() {
    status.textContent = pending || (account
      ? `Conectado como ${account.name}${account.company ? ` · ${account.company}` : ""}`
      : "Conta desconectada");
    connection.firstChild?.replaceWith(statusDot(account !== null));
    form.hidden = account !== null;
    email.disabled = password.disabled = connect.disabled = !!pending;
    accountActions.style.display = account === null ? "none" : "";
    disconnect.disabled = !!pending;
  }

  async function update(label: string, action: () => Promise<PontoAccount | null>) {
    if (pending) return;
    pending = label;
    error.hidden = true;
    draw();
    try {
      account = await action();
    } catch (reason) {
      error.textContent = typeof reason === "string" && accountErrors.has(reason)
        ? reason : "Não foi possível atualizar a conta do Ponto Meu.";
      error.hidden = false;
    } finally {
      pending = "";
      draw();
    }
  }

  function removeAccount() {
    return update("Desconectando…", async () => {
      await Bridge.pontoDisconnect();
      return null;
    });
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (pending) return;
    const user = email.value.trim();
    const secret = password.value;
    const validEmail = email.validity.valid;
    if (!validEmail || !secret) {
      error.textContent = validEmail ? "Informe a senha do Ponto Meu." : "Informe um e-mail válido.";
      error.hidden = false;
      (validEmail ? password : email).focus();
      return;
    }
    password.value = "";
    void update("Conectando…", async () => {
      const connected = await Bridge.pontoLogin(user, secret);
      email.value = "";
      return connected;
    });
  });

  void update("Carregando conta…", Bridge.pontoAccount);
  return section;
}
