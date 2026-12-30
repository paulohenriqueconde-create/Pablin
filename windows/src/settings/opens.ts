import { Bridge } from "../core/bridge";
import { OPENS_SIP_DOMAIN, OPENS_SIP_WS, opensError, validOpensSipServer, type OpensCredentialKind, type OpensPhoneMode } from "../core/opens";
import { t } from "../i18n/i18n";
import { h } from "../views/dom";

type Preferences = {
  extension: string;
  techChannel: string;
  mode: OpensPhoneMode;
  wsUrl: string;
  domain: string;
  microphone: boolean;
};

interface OpensSettingsHost {
  enabled(): boolean;
  setEnabled(on: boolean): void;
  autoAnswer(): boolean;
  setAutoAnswer(on: boolean): void;
  preferences(): Preferences;
  savePreferences(next: Preferences): Promise<void>;
  toggle(on: boolean, change: (on: boolean) => void): HTMLElement;
  setSwitch(el: HTMLElement, on: boolean): void;
}

export function opensSection(host: OpensSettingsHost) {
  let stored: OpensCredentialKind | null = null;
  let sipStored = false;
  let busy = false;
  let savedPreferences = host.preferences();

  const showLabel = t("Show Opens in the island");
  const show = host.toggle(host.enabled(), host.setEnabled);
  show.setAttribute("aria-label", showLabel);
  const autoLabel = t("Automatically answer the extension when dialing from Coucou");
  const autoAnswer = host.toggle(host.autoAnswer(), host.setAutoAnswer);
  autoAnswer.setAttribute("aria-label", autoLabel);
  const kind = h("select", { id: "opens-auth-kind" },
    h("option", { value: "login", text: t("Email and password") }),
    h("option", { value: "jwt", text: t("JWT token") }),
  );
  const email = h("input", {
    id: "opens-email", type: "email", maxlength: 320, autocomplete: "off", spellcheck: "false",
  });
  const emailRow = h("div", {}, row(t("Email"), email));
  const secret = h("input", {
    id: "opens-secret", type: "password", maxlength: 2500, autocomplete: "off", spellcheck: "false",
  });
  const secretLabel = h("label", { for: secret.id });
  const extension = h("input", {
    id: "opens-extension", type: "text", maxlength: 64, autocomplete: "off", spellcheck: "false",
    placeholder: t("Detect automatically"),
  });
  const tech = h("select", { id: "opens-technology" },
    h("option", { value: "", text: t("Automatic") }),
    h("option", { value: "SIP", text: "SIP" }),
    h("option", { value: "PJSIP", text: "PJSIP" }),
  );
  const techRow = row(t("Phone channel"), tech);
  const mode = h("select", { id: "opens-phone-mode" },
    h("option", { value: "webphone", text: "Webphone" }),
    h("option", { value: "sip", text: "Softphone Pablin" }),
  );
  const wsUrl = h("input", { id: "opens-sip-ws", type: "url", maxlength: 512, spellcheck: "false", placeholder: OPENS_SIP_WS });
  const domain = h("input", { id: "opens-sip-domain", type: "text", maxlength: 253, spellcheck: "false", placeholder: OPENS_SIP_DOMAIN });
  const sipPassword = h("input", { id: "opens-sip-password", type: "password", maxlength: 1024, autocomplete: "off" });
  const microphone = h("input", { id: "opens-sip-microphone", type: "checkbox" });
  const sipCredentialStatus = h("span", { class: "hint" });
  const removeSip = h("button", {
    type: "button", class: "danger", text: "Remover senha SIP",
    onclick: () => void perform(async () => {
      await Bridge.opensSipSetPassword("");
      sipStored = false;
      sipPassword.value = "";
    }, "Senha SIP removida."),
  });
  const sipRows = h("div", {},
    row("Servidor WebSocket SIP (wss://)", wsUrl),
    row("Domínio SIP", domain),
    row("Senha SIP do ramal", sipPassword, sipCredentialStatus),
    row("Permitir microfone durante chamadas no Pablin", microphone),
    h("div", { class: "row" }, removeSip),
    h("div", { class: "hint", text: "Confira o registro no cartão Opens da ilha. Desative o webphone da Opens para usar o mesmo ramal no Pablin." }),
  );
  const credentialStatus = h("span", { class: "hint" });
  const status = h("div", { class: "hint", role: "status", hidden: true });
  const save = h("button", { type: "submit", class: "primary", text: t("Save") });
  const test = h("button", {
    type: "button", text: t("Test connection"),
    onclick: () => void perform(Bridge.opensTest, t("Opens connection verified.")),
  });
  const remove = h("button", {
    type: "button", class: "danger", text: t("Remove credential"),
    onclick: () => void perform(async () => {
      await Bridge.opensClearCredential();
      stored = null;
      kind.value = "login";
      email.value = secret.value = "";
    }, t("Opens credential removed.")),
  });
  const form = h("form", {},
    row(t("Authentication type"), kind, credentialStatus),
    emailRow,
    h("div", { class: "row" }, secretLabel, secret),
    row(t("Default extension (optional)"), extension),
    techRow,
    row("Modo de telefonia", mode),
    sipRows,
    h("div", { class: "row" }, save, test, remove),
  );
  const webphoneRows = h("div", {},
    h("div", { class: "row" }, h("label", { text: autoLabel }), autoAnswer),
    h("div", { class: "row" },
      h("button", {
        type: "button", text: t("Allow Windows notifications for calls"),
        onclick: () => void perform(Bridge.opensAllowNotifications, t("Windows notification access checked.")),
      }),
    ),
  );
  const section = h("section", { "data-anchor": "integrations.opens" },
    h("h2", { text: "Opens Manager" }),
    h("div", { class: "row" }, h("label", { text: showLabel }), show),
    webphoneRows,
    h("div", { class: "hint", text: t("Credentials are stored in Windows Credential Manager. Use a JWT token for accounts with two-factor authentication.") }),
    form, status,
  );
  extension.value = savedPreferences.extension;
  tech.value = savedPreferences.techChannel;
  mode.value = savedPreferences.mode;
  wsUrl.value = savedPreferences.wsUrl;
  domain.value = savedPreferences.domain;
  microphone.checked = savedPreferences.microphone;

  function row(label: string, control: HTMLInputElement | HTMLSelectElement, detail?: HTMLElement) {
    return h("div", { class: "row" }, h("label", { for: control.id, text: label }), control, detail ?? null);
  }

  function sync() {
    const prefs = host.preferences();
    if (prefs.extension !== savedPreferences.extension) extension.value = prefs.extension;
    if (prefs.techChannel !== savedPreferences.techChannel) tech.value = prefs.techChannel;
    if (prefs.mode !== savedPreferences.mode) mode.value = prefs.mode;
    if (prefs.wsUrl !== savedPreferences.wsUrl) wsUrl.value = prefs.wsUrl;
    if (prefs.domain !== savedPreferences.domain) domain.value = prefs.domain;
    if (prefs.microphone !== savedPreferences.microphone) microphone.checked = prefs.microphone;
    savedPreferences = prefs;
    host.setSwitch(show, host.enabled());
    host.setSwitch(autoAnswer, host.autoAnswer());
    const login = kind.value === "login";
    const nativeSip = mode.value === "sip";
    sipRows.hidden = !nativeSip;
    techRow.hidden = nativeSip;
    webphoneRows.hidden = prefs.mode !== "webphone";
    emailRow.hidden = !login;
    email.disabled = busy || !login;
    secretLabel.textContent = login ? t("Password") : t("JWT token");
    kind.disabled = secret.disabled = extension.disabled = tech.disabled = busy;
    mode.disabled = busy;
    wsUrl.disabled = domain.disabled = sipPassword.disabled = microphone.disabled = busy || !nativeSip;
    removeSip.disabled = busy || !sipStored;
    sipCredentialStatus.textContent = sipStored ? "Senha SIP salva" : "Senha SIP pendente";
    credentialStatus.textContent = stored ? t("Credential saved") : t("No credential saved");
    test.disabled = busy || kind.value !== stored;
    remove.disabled = busy || !stored;
    const value = extension.value.trim();
    const validExtension = !value || /^[a-z0-9_.-]{1,64}$/i.test(value);
    extension.setCustomValidity(validExtension ? "" : t("Enter a valid extension."));
    const changed = prefs.extension !== value || prefs.techChannel !== tech.value || prefs.mode !== mode.value ||
      prefs.wsUrl !== wsUrl.value.trim() || prefs.domain !== domain.value.trim() || prefs.microphone !== microphone.checked;
    const validSip = !nativeSip || validOpensSipServer(wsUrl.value.trim(), domain.value.trim());
    wsUrl.setCustomValidity(validSip ? "" : "Informe um servidor WSS e um domínio SIP válidos da Opens.");
    const editingCredential = !!(secret.value || (login && email.value));
    const validCredential = login
      ? !!(email.value && email.validity.valid && secret.value) : !!secret.value.trim();
    save.disabled = busy || !validExtension || !validSip ||
      (editingCredential ? !validCredential : !changed && !(nativeSip && sipPassword.value));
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
      status.textContent = opensError(error);
    } finally {
      busy = false;
      status.hidden = !status.textContent;
      sync();
    }
  }

  kind.addEventListener("change", () => {
    email.value = secret.value = "";
    sync();
  });
  form.addEventListener("input", sync);
  form.addEventListener("change", sync);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const selected = kind.value as OpensCredentialKind;
    const value = secret.value;
    const mail = selected === "login" ? email.value.trim() : undefined;
    const next: Preferences = {
      extension: extension.value.trim(), techChannel: tech.value, mode: mode.value as OpensPhoneMode,
      wsUrl: wsUrl.value.trim(), domain: domain.value.trim(), microphone: microphone.checked,
    };
    const sipSecret = next.mode === "sip" ? sipPassword.value : "";
    void perform(async () => {
      if (value) {
        await Bridge.opensSetCredential(selected, value, mail);
        stored = selected;
        secret.value = email.value = "";
      }
      if (next.extension !== savedPreferences.extension || next.techChannel !== savedPreferences.techChannel ||
          next.mode !== savedPreferences.mode || next.wsUrl !== savedPreferences.wsUrl ||
          next.domain !== savedPreferences.domain || next.microphone !== savedPreferences.microphone) {
        await host.savePreferences(next);
      }
      if (sipSecret) {
        await Bridge.opensSipSetPassword(sipSecret);
        sipPassword.value = "";
      }
      sipStored = await Bridge.opensSipHasPassword();
    }, t("Opens settings saved."));
  });
  void perform(async () => {
    [stored, sipStored] = await Promise.all([Bridge.opensCredentialKind(), Bridge.opensSipHasPassword()]);
    kind.value = stored ?? "login";
  }, "");
  return { section, sync };
}
