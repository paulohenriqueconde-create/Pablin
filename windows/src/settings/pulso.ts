import { Bridge } from "../core/bridge";
import { pulsoError, type PulsoCredentialKind } from "../core/pulso";
import { t } from "../i18n/i18n";
import { h } from "../views/dom";

interface PulsoSettingsHost {
  enabled(): boolean;
  setEnabled(on: boolean): void;
  toggle(on: boolean, change: (on: boolean) => void): HTMLElement;
  setSwitch(el: HTMLElement, on: boolean): void;
}

export function pulsoSection(host: PulsoSettingsHost) {
  let stored: PulsoCredentialKind | null = null;
  let busy = false;
  const showLabel = t("Show Pulso in the island");
  const show = host.toggle(host.enabled(), on => {
    host.setEnabled(on);
    sync();
  });
  show.setAttribute("aria-label", showLabel);
  const kind = h("select", { id: "pulso-credential-kind" },
    h("option", { value: "login", text: t("Username and password") }),
    h("option", { value: "bearer", text: t("Bearer token") }),
    h("option", { value: "cookie", text: t("Session cookie") }),
  );
  kind.value = "login";
  const username = h("input", {
    id: "pulso-username", type: "text", autocomplete: "off", autocapitalize: "off",
    spellcheck: "false", maxlength: 320,
  });
  const loginFields = h("div", {},
    h("div", { class: "row" }, h("label", { for: username.id, text: t("Username / Email") }), username),
  );
  const secret = h("input", {
    id: "pulso-credential", type: "password", autocomplete: "off", spellcheck: "false",
    maxlength: 2400, required: true,
  });
  const secretLabel = h("label", { for: secret.id });
  const hint = h("div", { class: "hint" });
  const saved = h("span", { class: "hint" });
  const status = h("div", { class: "hint", role: "status", hidden: true });
  const save = h("button", { type: "submit", class: "primary", text: t("Save") });
  const test = h("button", {
    type: "button", text: t("Test connection"),
    onclick: () => void perform(Bridge.pulsoTest, t("Pulso connection verified.")),
  });
  const remove = h("button", {
    type: "button", class: "danger", text: t("Remove credential"),
    onclick: () => void perform(async () => {
      await Bridge.pulsoClearCredential();
      stored = null;
      kind.value = "login";
      username.value = "";
      secret.value = "";
    }, t("Pulso credential removed.")),
  });
  const editor = h("form", {},
    h("div", { class: "row" }, h("label", { for: kind.id, text: t("Authentication type") }), kind, saved),
    loginFields,
    h("div", { class: "row" }, secretLabel, secret),
    h("div", { class: "row" }, save, test, remove),
  );
  const section = h("section", { "data-anchor": "integrations.pulso" },
    h("h2", { text: "Pulso (WebRota)" }),
    h("div", { class: "row" }, h("label", { text: showLabel }), show),
    hint, editor, status,
  );

  function sync() {
    const isLogin = kind.value === "login";
    host.setSwitch(show, host.enabled());
    loginFields.hidden = !isLogin;
    username.required = isLogin;
    secret.maxLength = isLogin ? 1024 : 2400;
    secretLabel.textContent = isLogin ? t("Password") : t("Pulso credential");
    hint.textContent = isLogin
      ? t("Coucou uses Windows Credential Manager to sign in to Pulso when you run a query.")
      : t("Save a Pulso token or a session cookie in name=value format. The credential is stored in Windows Credential Manager.");
    saved.textContent = stored ? t("Credential saved") : t("No credential saved");
    kind.disabled = secret.disabled = busy;
    username.disabled = busy || !isLogin;
    const hasInput = isLogin ? username.value.trim() && secret.value : secret.value.trim();
    save.disabled = busy || !hasInput;
    test.disabled = busy || stored !== kind.value;
    remove.disabled = busy || !stored;
  }

  async function perform(action: () => Promise<void>, success: string) {
    if (busy) return;
    busy = true;
    status.hidden = true;
    sync();
    try {
      await action();
      status.textContent = success;
    } catch (error) {
      status.textContent = pulsoError(error);
    } finally {
      busy = false;
      status.hidden = !status.textContent;
      sync();
    }
  }

  kind.addEventListener("change", () => {
    secret.value = "";
    sync();
  });
  username.addEventListener("input", sync);
  secret.addEventListener("input", sync);
  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    const selected = kind.value as PulsoCredentialKind;
    const login = selected === "login" ? username.value.trim() : undefined;
    const value = login === undefined ? secret.value.trim() : secret.value;
    if (!value || login === "") return;
    void perform(async () => {
      await Bridge.pulsoSetCredential(selected, value, login);
      stored = selected;
      username.value = "";
      secret.value = "";
    }, t("Pulso credential saved."));
  });
  void perform(async () => {
    stored = await Bridge.pulsoCredentialKind();
    if (stored) kind.value = stored;
  }, "");
  return { section, sync };
}
