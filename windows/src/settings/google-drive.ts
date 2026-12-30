import { Bridge } from "../core/bridge";
import { GoogleAccount, type GoogleProfile } from "../core/google-account";
import { h } from "../views/dom";

interface SyncStatus {
  profile: GoogleProfile;
  busy: boolean;
  message: string;
  error?: boolean;
}

let syncStatus: SyncStatus | undefined;
const syncEvents = new EventTarget();

function setStatus(status: SyncStatus) {
  syncStatus = status;
  syncEvents.dispatchEvent(new Event("change"));
}

async function sync(restore: boolean) {
  const account = GoogleAccount.current;
  if (account.kind !== "autenticado" || syncStatus?.busy) return;
  const profile = account.profile;
  setStatus({ profile, busy: true, message: restore ? "Restaurando configurações…" : "Salvando configurações na nuvem…" });
  try {
    let message: string;
    if (restore) {
      const applied = await Bridge.driveSyncConfigPull();
      message = applied ? "Configurações restauradas do Google Drive." : "As configurações locais já estão iguais ao backup.";
    } else {
      await Bridge.driveSyncConfigPush();
      message = "Configurações salvas em Pablin/config.json no Google Drive.";
    }
    setStatus({ profile, busy: false, message });
  } catch (reason) {
    // These commands return user-facing messages from Rust. JS/runtime errors have a local fallback.
    const message = typeof reason === "string" && reason
      ? reason : "Não foi possível sincronizar com o Google Drive. Tente novamente.";
    setStatus({ profile, busy: false, message, error: true });
  }
}

export function googleDriveControls(signal: AbortSignal, onBusy: (busy: boolean) => void): HTMLElement {
  const status = h("p", { class: "hint", role: "status" });
  const save = h("button", { type: "button", text: "Salvar na nuvem", onclick: () => void sync(false) });
  const restore = h("button", { type: "button", text: "Restaurar da nuvem", onclick: ask });
  const confirm = h("button", { type: "button", class: "primary", text: "Confirmar restauração", onclick: apply });
  const cancel = h("button", { type: "button", text: "Cancelar", onclick: dismiss });
  const confirmation = h("div", { class: "google-drive-confirmation", hidden: true },
    h("p", { text: "Restaurar vai substituir as preferências locais que estiverem no backup. A senha SIP e as permissões deste computador serão mantidas." }),
    h("div", { class: "row" }, confirm, cancel),
  );
  const panel = h("div", { class: "google-drive-settings", hidden: true },
    h("div", { class: "row" }, save, restore), confirmation, status,
  );
  let confirming = false;

  function ask() {
    confirming = true;
    draw();
    confirm.focus();
  }

  function dismiss() {
    confirming = false;
    draw();
    restore.focus();
  }

  function apply() {
    if (!confirming) return;
    confirming = false;
    void sync(true);
  }

  function draw() {
    const account = GoogleAccount.current;
    const connected = account.kind === "autenticado";
    if (syncStatus && !syncStatus.busy && (!connected || syncStatus.profile !== account.profile)) {
      syncStatus = undefined;
    }
    const state = connected && syncStatus?.profile === account.profile ? syncStatus : undefined;
    if (!connected || state?.busy) confirming = false;
    panel.hidden = !connected;
    confirmation.hidden = !confirming;
    save.disabled = restore.disabled = !!state?.busy || confirming;
    status.textContent = state?.message ?? "Backup de preferências no Google Drive.";
    status.classList.toggle("google-account-error", !!state?.error);
    onBusy(!!state?.busy);
  }

  syncEvents.addEventListener("change", draw, { signal });
  GoogleAccount.subscribe(draw, signal);
  return panel;
}
