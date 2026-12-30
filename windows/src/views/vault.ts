import { VaultState, type VaultSyncSummary } from "../core/vault";
import { h } from "./dom";
import { renderMarkdown, writeClipboard } from "./markdown";

interface VaultActions {
  keyboard(on: boolean): void;
  holdOpen(on: boolean): void;
}

const modifiedDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const count = (value: number, label: string) => `${value} ${label}${value === 1 ? "" : "s"}`;

function syncLabel(summary: VaultSyncSummary): string {
  return [count(summary.uploaded, "enviado"), count(summary.downloaded, "baixado"),
    `${summary.unchanged} sem alterações`].join(" · ");
}

export function buildVaultPanel(actions: VaultActions) {
  const vault = new VaultState();
  let visible = false;
  let keyboard = false;
  let holding = false;
  let creating = false;
  let confirming = false;
  let previewing = false;
  let shownFilename: string | undefined;
  let notice = "";
  let copyFailed = false;

  const feedback = h("p", { class: "vault-feedback", role: "status" });
  const editorFeedback = h("p", { class: "vault-feedback", role: "status" });
  const button = (text: string, onclick: () => void, style = "") =>
    h("button", { type: "button", class: `vault-button ${style}`.trim(), text, onclick });

  const search = h("input", {
    type: "search", class: "vault-search", placeholder: "Buscar notas ou #tags",
    "aria-label": "Buscar notas por título, conteúdo ou tag", spellcheck: "false",
    oninput: () => vault.setQuery(search.value),
  });
  const tag = button("", () => {
    vault.setTag(null);
    search.focus();
  }, "vault-tag");
  const filters = h("div", { class: "vault-filters" }, search, tag);
  const add = button("+ Novo card", () => {
    creating = true;
    titleInput.value = "";
    paint();
    titleInput.focus();
  }, "vault-accent");
  const sync = button("Sincronizar", () => void vault.sync());
  const listTitle = h("h2", { text: "Notas / Cards", tabindex: -1 });
  const cards = h("div", { class: "vault-cards", "aria-label": "Cards do Vault" });
  const reload = button("Tentar novamente", () => void vault.refresh());

  const titleInput = h("input", {
    class: "vault-search", type: "text", placeholder: "Título do card", "aria-label": "Título do novo card",
    required: true, maxlength: 100,
  });
  const create = h("button", { type: "submit", class: "vault-button vault-accent", text: "Criar card" });
  const cancelCreate = button("Cancelar", dismissCreate);
  const form = h("form", { class: "vault-create", onsubmit: (event) => {
    event.preventDefault();
    void vault.create(titleInput.value);
  } }, titleInput, create, cancelCreate);
  const list = h("div", { class: "vault-list" },
    h("header", { class: "vault-bar" }, listTitle, add, sync),
    filters, form, feedback, cards, reload);

  const back = button("Voltar", () => void vault.back());
  const heading = h("h2");
  const preview = h("div", { class: "vault-preview", tabindex: 0, "aria-label": "Prévia em Markdown" });
  const editor = h("textarea", {
    class: "vault-editor", "aria-label": "Conteúdo em Markdown", rows: 4,
    oninput: () => {
      notice = "";
      copyFailed = false;
      vault.edit(editor.value);
    },
  });
  const previewToggle = button("Prévia", () => {
    previewing = !previewing;
    if (previewing && vault.draft) renderMarkdown(preview, vault.draft.content);
    paint();
    if (!previewing) editor.focus();
  });
  const copy = button("Copiar", () => void copyNote());
  const remove = button("Excluir", () => {
    confirming = true;
    paint();
    confirm.focus();
  });
  const confirm = button("Excluir cópia local", () => {
    confirming = false;
    void vault.remove();
  }, "vault-danger");
  const cancelDelete = button("Cancelar", dismissDelete);
  const deletion = h("div", { class: "vault-delete", role: "group", "aria-label": "Confirmar exclusão" },
    h("p", { text: "A cópia local será excluída. Se a nota ainda estiver no Google Drive, ela poderá voltar na próxima sincronização." }),
    h("div", { class: "vault-bar" }, confirm, cancelDelete));
  const retrySave = button("Tentar salvar", () => void vault.flush());
  const editorPanel = h("div", { class: "vault-edit" },
    h("header", { class: "vault-bar" }, back, heading, previewToggle, copy, remove),
    editor, preview, deletion,
    h("div", { class: "vault-editor-footer" }, editorFeedback, retrySave));
  const el = h("section", { class: "vault-panel", lang: "pt-BR", dir: "ltr", "aria-label": "Vault de notas" }, list, editorPanel);

  for (const field of [search, titleInput, editor]) {
    field.addEventListener("pointerdown", acquireKeyboard);
    field.addEventListener("focus", () => { acquireKeyboard(); syncHold(); });
    field.addEventListener("blur", () => queueMicrotask(syncHold));
  }
  el.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || !(confirming || creating || vault.draft)) return;
    event.stopPropagation();
    if (vault.activity) return;
    if (confirming) dismissDelete();
    else if (creating) dismissCreate();
    else void vault.back();
  });

  function acquireKeyboard() {
    if (!visible || keyboard) return;
    keyboard = true;
    actions.keyboard(true);
  }

  function syncHold() {
    const next = visible && (creating || !!vault.draft || document.activeElement === search);
    if (holding === next) return;
    holding = next;
    actions.holdOpen(next);
  }

  function dismissCreate() {
    creating = false;
    paint();
    add.focus();
  }

  function dismissDelete() {
    confirming = false;
    paint();
    remove.focus();
  }

  async function copyNote() {
    const draft = vault.draft;
    if (!draft) return;
    const copied = await writeClipboard(draft.content);
    if (vault.draft !== draft) return;
    copyFailed = !copied;
    notice = copied ? "Markdown copiado." : "Não foi possível copiar o Markdown.";
    paint();
  }

  function paintCards() {
    const notes = vault.filteredNotes;
    cards.replaceChildren(...notes.map((note) => {
      const date = new Date(note.updated_at);
      const time = Number.isNaN(date.valueOf()) ? null : h("time", {
        datetime: date.toISOString(), text: modifiedDate.format(date), title: "Data de modificação",
      });
      const open = h("button", {
        class: "vault-card-open", type: "button", disabled: vault.listBusy,
        onclick: () => void vault.open(note),
      },
      h("div", { class: "vault-card-heading" }, h("strong", { text: note.title, title: note.title }), time),
      note.preview ? h("span", { class: "vault-card-preview", text: note.preview }) : null);
      const tags = h("div", { class: "vault-tags" }, ...note.tags.map((value) => {
        const chip = button(`#${value}`, () => {
          vault.setTag(value);
          search.focus();
        }, "vault-tag");
        chip.title = `Filtrar por #${value}`;
        chip.setAttribute("aria-pressed", String(vault.tag === value));
        return chip;
      }));
      return h("article", { class: "vault-card" }, open, note.tags.length ? tags : null);
    }));
    if (!notes.length && !vault.listing && !vault.searching && !vault.listError) {
      cards.append(h("p", { class: "vault-empty", text: vault.notes.length
        ? "Nenhuma nota corresponde à busca." : "Crie um card para começar a anotar." }));
    }
  }

  function paintList() {
    const state = vault.syncState;
    const error = vault.problem || vault.listError || (state.kind === "erro" ? state.message : "");
    feedback.textContent = error || (vault.activity === "abrindo" ? "Abrindo nota…"
      : vault.activity === "criando" ? "Criando card…"
      : state.kind === "sincronizando" ? "Sincronizando com o Google Drive…"
      : vault.listing ? "Carregando notas…"
      : vault.searching ? "Buscando no conteúdo…"
      : vault.searchError ? "Algumas notas não puderam ser pesquisadas."
      : state.kind === "sucesso" ? syncLabel(state.summary) : "");
    feedback.classList.toggle("vault-error", !!error);
    feedback.title = state.kind === "sucesso" ? `Última sincronização: ${modifiedDate.format(state.summary.synced_at)}` : "";
    sync.textContent = state.kind === "sincronizando" ? "Sincronizando…" : "Sincronizar";
    filters.hidden = cards.hidden = !visible || creating;
    tag.hidden = !vault.tag;
    tag.textContent = vault.tag ? `#${vault.tag} ×` : "";
    if (vault.tag) tag.setAttribute("aria-label", `Limpar filtro #${vault.tag}`);
    form.hidden = !creating;
    reload.hidden = !vault.listError || creating;
    add.disabled = sync.disabled = vault.listBusy || creating;
    create.disabled = cancelCreate.disabled = titleInput.disabled = vault.listBusy;
    if (!creating) paintCards();
  }

  function paint() {
    const draft = vault.draft;
    list.hidden = !!draft;
    editorPanel.hidden = !draft;
    if (!draft) {
      const returning = shownFilename !== undefined;
      shownFilename = undefined;
      if (visible) {
        paintList();
        if (returning) listTitle.focus();
      }
      syncHold();
      return;
    }

    const opening = shownFilename !== draft.note.filename;
    if (opening) {
      shownFilename = draft.note.filename;
      creating = confirming = previewing = false;
      notice = "";
      copyFailed = false;
      editor.value = draft.content;
      editor.setSelectionRange(draft.content.length, draft.content.length);
    }
    heading.textContent = draft.note.title;
    heading.title = draft.note.title;
    editor.hidden = confirming || previewing;
    preview.hidden = confirming || !previewing;
    deletion.hidden = !confirming;
    editor.readOnly = !!vault.activity;
    back.disabled = previewToggle.disabled = copy.disabled = remove.disabled = !!vault.activity || confirming;
    previewToggle.textContent = previewing ? "Editar" : "Prévia";
    previewToggle.setAttribute("aria-pressed", String(previewing));
    retrySave.hidden = !vault.saveError || confirming;
    retrySave.disabled = !!vault.activity || vault.writing;
    const error = vault.problem || vault.saveError;
    editorFeedback.textContent = error || (vault.activity === "excluindo" ? "Excluindo…"
      : vault.writing ? "Salvando…"
      : notice || (vault.dirty ? "Edição pendente…" : "Salvo neste computador."));
    editorFeedback.classList.toggle("vault-error", !!error || copyFailed);
    if (opening && visible) editor.focus();
    syncHold();
  }

  vault.subscribe(paint);
  paint();
  return { el, sync(active: boolean) {
    if (active === visible) return;
    visible = active;
    if (!active) {
      creating = confirming = false;
      if (keyboard) {
        keyboard = false;
        actions.keyboard(false);
      }
    }
    vault.setVisible(active);
    paint();
  } };
}
