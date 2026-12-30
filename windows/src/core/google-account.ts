import { Bridge, IS_TAURI } from "./bridge";

export interface GoogleProfile {
  name?: string;
  email?: string;
  picture?: string;
}

export interface GoogleSession extends GoogleProfile {
  authenticated: boolean;
}

type GoogleAction = "restaurar" | "entrar" | "cancelar" | "sair";
type GoogleAccountView =
  | { kind: "desconectado"; message?: string }
  | { kind: "carregando"; action: Exclude<GoogleAction, "entrar"> }
  | { kind: "aguardando_navegador" }
  | { kind: "autenticado"; profile: GoogleProfile }
  | { kind: "erro"; action: GoogleAction; message: string };

const fallbackError: Record<GoogleAction, string> = {
  restaurar: "Não foi possível verificar sua sessão do Google. Tente novamente.",
  entrar: "Não foi possível entrar com Google. Tente novamente.",
  cancelar: "Não foi possível cancelar a entrada. Tente cancelar novamente.",
  sair: "Não foi possível sair da conta Google. Tente novamente.",
};

const backendErrors = new Map([
  ["Defina GOOGLE_CLIENT_ID para conectar a conta Google.", "Defina GOOGLE_CLIENT_ID e reabra o Pablin para entrar com Google."],
  ["Já existe uma conexão com o Google em andamento.", "Já existe uma autorização do Google em andamento. Conclua-a no navegador ou tente novamente."],
  ["A autorização do Google foi cancelada.", "A autorização do Google foi cancelada."],
  ["Não foi possível receber o retorno local do Google.", "Não foi possível receber o retorno do navegador. Tente entrar novamente."],
  ["O tempo para autorizar o Pablin no Google expirou. Tente novamente.", "O prazo de 3 minutos para autorizar o Google expirou. Tente novamente."],
  ["Não foi possível comunicar com o Google. Tente novamente.", "Não foi possível conectar ao Google. Confira sua conexão e tente novamente."],
  ["O Google rejeitou a credencial OAuth. Confira GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.", "O Google não aceitou a configuração de entrada. Confira GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET."],
  ["O Google recusou a autorização. Conecte a conta novamente.", "O Google recusou a autorização. Tente entrar novamente."],
  ["Autorize o acesso solicitado ao Google Drive para concluir a conexão.", "Autorize o acesso ao Google Drive para concluir a entrada."],
  ["Não foi possível acessar a sessão Google no Gerenciador de Credenciais do Windows.", "Não foi possível acessar a sessão no Gerenciador de Credenciais do Windows. Tente novamente."],
]);

function sessionView(session: GoogleSession): GoogleAccountView {
  const { authenticated, name, email, picture } = session;
  if (!authenticated) return { kind: "desconectado" };
  return { kind: "autenticado", profile: { name, email, picture } };
}

export class GoogleAccountState {
  #view: GoogleAccountView = { kind: "desconectado" };
  #revision = 0;
  #listeners = new Set<(view: GoogleAccountView) => void>();

  get current(): GoogleAccountView { return this.#view; }

  subscribe(listener: (view: GoogleAccountView) => void, signal: AbortSignal) {
    if (signal.aborted) return;
    this.#listeners.add(listener);
    signal.addEventListener("abort", () => this.#listeners.delete(listener), { once: true });
    listener(this.#view);
  }

  async restore() {
    if (!IS_TAURI) return;
    const view = this.#view;
    if (view.kind === "aguardando_navegador" || view.kind === "carregando") return;
    await this.#run("restaurar", async () => sessionView(await Bridge.googleSessionStatus()));
  }

  async login() {
    const view = this.#view;
    if (view.kind !== "desconectado" && !(view.kind === "erro" && view.action === "entrar")) return;
    if (!IS_TAURI) {
      this.#set({ kind: "erro", action: "entrar", message: "Abra o aplicativo Pablin para entrar com Google." });
      return;
    }
    await this.#run("entrar", async () => sessionView(await Bridge.googleLogin()));
  }

  async logout() {
    const view = this.#view;
    let action: "cancelar" | "sair";
    if (view.kind === "aguardando_navegador") action = "cancelar";
    else if (view.kind === "autenticado") action = "sair";
    else if (view.kind === "erro" && (view.action === "cancelar" || view.action === "sair")) action = view.action;
    else return;
    await this.#run(action, async () => {
      await Bridge.googleLogout();
      return { kind: "desconectado", message: action === "cancelar" ? "Login cancelado." : "Você saiu da conta Google." };
    });
  }

  #set(view: GoogleAccountView) {
    this.#view = view;
    for (const listener of this.#listeners) listener(view);
  }

  async #run(action: GoogleAction, request: () => Promise<GoogleAccountView>) {
    // A cancelled login can still resolve while logout is in flight. Only the latest action owns the view.
    const revision = ++this.#revision;
    this.#set(action === "entrar" ? { kind: "aguardando_navegador" } : { kind: "carregando", action });
    try {
      const view = await request();
      if (revision !== this.#revision) return;
      this.#set(view);
    } catch (reason) {
      if (revision !== this.#revision) return;
      const detail = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "";
      this.#set({ kind: "erro", action, message: backendErrors.get(detail) ?? fallbackError[action] });
    }
  }
}

export const GoogleAccount = new GoogleAccountState();
