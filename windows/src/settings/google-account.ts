import { GoogleAccount, type GoogleProfile } from "../core/google-account";
import { h } from "../views/dom";
import { googleDriveControls } from "./google-drive";

function avatarUrl(picture?: string): string | undefined {
  if (!picture) return;
  try {
    const url = new URL(picture);
    if (url.protocol === "https:" && /^lh\d+\.googleusercontent\.com$/.test(url.host) &&
        !url.username && !url.password) return url.href;
  } catch {
    // Invalid or missing profile photos use the initials.
  }
}

function profileAvatar({ name, email, picture }: GoogleProfile): HTMLElement {
  const initials = name?.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join("")
    || Array.from(email ?? "")[0] || "G";
  const avatar = h("span", { class: "google-account-avatar", "aria-hidden": "true", text: initials.toLocaleUpperCase("pt-BR") });
  const url = avatarUrl(picture);
  if (url) {
    const image = h("img", { alt: "", decoding: "async", referrerpolicy: "no-referrer", hidden: true });
    image.addEventListener("load", () => { image.hidden = false; }, { once: true });
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = url;
    avatar.append(image);
  }
  return avatar;
}

export function googleAccountSection(signal: AbortSignal): HTMLElement {
  const login = h("button", { type: "button", class: "primary", text: "Entrar com Google", onclick: () => void GoogleAccount.login() });
  const retry = h("button", { type: "button", text: "Tentar novamente", onclick: () => void GoogleAccount.restore() });
  const end = h("button", { type: "button", text: "Sair", onclick: () => void GoogleAccount.logout() });
  const status = h("div", { class: "hint google-account-status", role: "status" });
  const profile = h("div", { class: "google-account-profile" });
  const error = h("div", { class: "hint google-account-error", role: "alert" });
  let syncing = false;
  const drive = googleDriveControls(signal, (busy) => {
    syncing = busy;
    end.disabled = syncing || GoogleAccount.current.kind === "carregando";
  });
  const section = h("section", { "data-anchor": "general.google-account", lang: "pt-BR" },
    h("h2", { text: "Conta Google" }),
    h("div", { class: "google-account-row" },
      h("div", { class: "google-account-info" }, status, profile),
      login, retry, end),
    error,
    drive,
  );

  GoogleAccount.subscribe((view) => {
    const busy = view.kind === "carregando";
    const waiting = view.kind === "aguardando_navegador";
    const cancel = waiting || ((busy || view.kind === "erro") && view.action === "cancelar");
    login.hidden = view.kind !== "desconectado" && !(view.kind === "erro" && view.action === "entrar");
    retry.hidden = !(view.kind === "erro" && view.action === "restaurar");
    end.hidden = !cancel && view.kind !== "autenticado" &&
      !((busy || view.kind === "erro") && view.action === "sair");
    end.disabled = busy || syncing;
    end.textContent = cancel ? "Cancelar" : "Sair";
    status.toggleAttribute("data-pending", busy || waiting);
    error.textContent = view.kind === "erro" ? view.message : "";
    profile.replaceChildren();

    switch (view.kind) {
      case "desconectado":
        status.textContent = view.message ?? "Nenhuma conta conectada.";
        break;
      case "carregando":
        status.textContent = view.action === "restaurar" ? "Verificando sessão…"
          : view.action === "cancelar" ? "Cancelando entrada…" : "Saindo da conta Google…";
        break;
      case "aguardando_navegador":
        status.textContent = "Aguardando autorização no navegador…";
        break;
      case "autenticado": {
        status.textContent = "";
        const { name, email } = view.profile;
        profile.append(profileAvatar(view.profile), h("div", {},
          name ? h("strong", { text: name }) : null,
          email ? h("div", { class: "hint", text: email }) : null));
        break;
      }
      case "erro":
        status.textContent = "";
        break;
    }
  }, signal);

  return section;
}
