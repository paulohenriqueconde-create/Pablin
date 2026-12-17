import { Bridge, onEvent } from "../core/bridge";
import {
  canClaimTaiga, filterTaigaCards, taigaCardKey,
  type TaigaAccount, type TaigaCard, type TaigaDetail, type TaigaFilter,
} from "../core/taiga";
import { t, tl } from "../i18n/i18n";
import { h } from "./dom";
import { renderMarkdown } from "./markdown";

interface TaigaPanelOptions {
  compact?: boolean;
  openFull?: () => void;
  keyboard?: (on: boolean) => void;
  holdOpen?: (on: boolean) => void;
}

export function buildTaigaPanel(options: TaigaPanelOptions = {}) {
  let account: TaigaAccount | null = null;
  let cards: TaigaCard[] = [];
  let selected: TaigaCard | null = null;
  let detail: TaigaDetail | null = null;
  let filter: TaigaFilter = "queue";
  let visibility: AbortController | null = null;
  let listRequest = 0;
  let detailRequest = 0;
  let loading = false;
  let reading = false;
  let busy = false;
  const drafts = new Map<string, string>();
  const note = h("div", { class: "taiga-note", role: "status", hidden: true });

  const button = (label: ReturnType<typeof tl>, onclick: () => void, primary = false) =>
    h("button", { type: "button", class: primary ? "taiga-btn taiga-primary" : "taiga-btn", text: label, onclick });
  const refresh = button(tl("Refresh Taiga"), () => void load());
  const accountName = h("span", { class: "taiga-account" });
  const openFull = options.openFull && button(tl("Open Taiga panel"), options.openFull);
  const logout = button(tl("Disconnect Taiga"), () => void accountAction(async () => {
    await Bridge.taigaLogout();
    showAccount(null);
  }));
  const nameBox = h("input", { autocomplete: "username", required: true, "aria-label": tl("Taiga username"), placeholder: tl("Taiga username") });
  const passwordBox = h("input", { type: "password", autocomplete: "current-password", required: true, "aria-label": tl("Password"), placeholder: tl("Password") });
  const login = h("button", { type: "submit", class: "taiga-btn taiga-primary", text: tl("Connect Taiga") });
  const form = h("form", { class: "taiga-login", hidden: true }, nameBox, passwordBox, login);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const username = nameBox.value.trim();
    const password = passwordBox.value;
    if (!username || !password || busy) return;
    passwordBox.value = "";
    void accountAction(async () => {
      showAccount(await Bridge.taigaLogin(username, password));
      await load();
    });
  });

  const filterButtons = new Map<TaigaFilter, HTMLButtonElement>();
  const filters = h("div", { class: "taiga-filters" });
  for (const [value, label] of [
    ["queue", tl("Analysis queue")], ["mine", tl("My Taiga cards")], ["all", tl("All analysis cards")],
  ] as const) {
    const tab = button(label, () => {
      filter = value;
      if (account && selected && !filterTaigaCards(cards, filter, account).some((card) => sameCard(card, selected))) {
        pick(null);
      }
      renderList();
    });
    filterButtons.set(value, tab);
    filters.append(tab);
  }

  const rows = h("div", { class: "taiga-rows" });
  const content = h("div", { class: "taiga-detail-content" });
  const claim = button(tl("Claim and move"), () => void mutate("claim"), true);
  const reply = button(tl("Write Taiga reply"), () => {
    if (!detail) return;
    compose.hidden = false;
    reply.hidden = true;
    editor.focus();
  });
  const link = button(tl("Open card in Taiga"), () => { if (detail?.url) void Bridge.openUrl(detail.url); });
  link.classList.add("taiga-card-link");
  const controls = h("div", { class: "taiga-controls taiga-card-actions" }, claim, reply, link);
  const editor = h("textarea", { rows: 2, maxlength: 1000, "aria-label": tl("Taiga reply"), placeholder: tl("Taiga reply") });
  const send = h("button", { type: "submit", class: "taiga-btn taiga-primary", text: tl("Send Taiga reply") });
  const cancel = button(tl("Close Taiga editor"), closeEditor);
  const compose = h("form", { class: "taiga-compose", hidden: true }, editor, h("div", { class: "taiga-controls" }, send, cancel));
  compose.addEventListener("submit", (event) => { event.preventDefault(); void mutate("reply"); });
  editor.addEventListener("input", () => {
    if (selected) {
      const key = taigaCardKey(selected);
      if (editor.value) drafts.set(key, editor.value);
      else drafts.delete(key);
    }
    syncControls();
  });
  for (const type of ["focus", "blur"] as const) {
    editor.addEventListener(type, () => {
      options.keyboard?.(type === "focus");
      options.holdOpen?.(type === "focus");
    });
  }
  editor.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape" && !busy) closeEditor();
  });
  const workspace = h("div", { class: "taiga-workspace", hidden: true },
    h("div", { class: "taiga-list" }, filters, rows),
    h("div", { class: "taiga-detail" }, content, controls, compose));
  const el = h("section", { class: options.compact ? "taiga-panel taiga-compact" : "taiga-panel" },
    h("div", { class: "taiga-heading" },
      h("h1", { text: tl("Taiga analysis") }), accountName,
      refresh, openFull, options.compact ? null : logout),
    note, form, workspace);

  function sameCard(card: TaigaCard, other: TaigaCard | null): boolean {
    return other !== null && taigaCardKey(card) === taigaCardKey(other);
  }

  function say(message = "", error = false) {
    note.textContent = message;
    note.hidden = !message;
    note.classList.toggle("taiga-error", error);
  }

  function fail(error: unknown) {
    say(typeof error === "string" ? error : t("Taiga request failed"), true);
  }

  function closeEditor() {
    editor.blur();
    compose.hidden = true;
    syncControls();
  }

  function showAccount(next: TaigaAccount | null) {
    if (account?.id !== next?.id) {
      cards = [];
      drafts.clear();
      pick(null);
    }
    account = next;
    renderList();
  }

  function syncControls() {
    const canAct = !!detail && !busy && !reading && !loading && visibility !== null;
    controls.hidden = !detail;
    claim.hidden = !account || !detail || !canClaimTaiga(detail.card, account);
    claim.disabled = !canAct;
    reply.hidden = !compose.hidden;
    reply.disabled = !canAct;
    link.hidden = !detail?.url;
    send.disabled = !canAct || !editor.value.trim();
    cancel.disabled = busy;
    editor.readOnly = busy;
    refresh.disabled = busy || loading;
    logout.hidden = !account;
    logout.disabled = busy || loading;
    login.disabled = busy || loading;
    for (const tab of filterButtons.values()) tab.disabled = busy;
  }

  function renderList() {
    accountName.textContent = account?.name ?? "";
    workspace.hidden = !account;
    form.hidden = Boolean(options.compact || account || loading);
    if (account) {
      for (const [value, tab] of filterButtons) tab.setAttribute("aria-pressed", String(filter === value));
      const visible = filterTaigaCards(cards, filter, account);
      rows.replaceChildren(...visible.map((card) => h("button", {
        type: "button", class: "taiga-row", "aria-pressed": String(sameCard(card, selected)),
        onclick: () => pick(card),
      }, h("b", { text: `#${card.ref} · ${card.title}` }),
      h("span", {}, card.status === "analysis" ? tl("Taiga analysis stage") : tl("Taiga treatment stage"),
        " · ", card.assignee?.name || tl("Taiga unassigned")))));
      if (!visible.length) rows.append(h("span", { class: "taiga-empty", text: tl("No Taiga cards in this view") }));
    }
    syncControls();
  }

  function renderDetail() {
    const scrollTop = content.scrollTop;
    if (!detail) {
      content.replaceChildren(h("span", { class: "taiga-empty", text: reading ? tl("Reading Taiga card") : tl("Select a Taiga card") }));
    } else {
      const { card, description, comments, attachments } = detail;
      const body = h("div", { class: "taiga-description md" });
      renderMarkdown(body, description || "");
      content.replaceChildren(
        h("h2", { text: `#${card.ref} · ${card.title}` }),
        h("p", { class: "taiga-meta" },
          card.status === "analysis" ? tl("Taiga analysis stage") : tl("Taiga treatment stage"),
          " · ", card.assignee?.name || tl("Taiga unassigned")),
        body,
      );
      if (attachments.length) {
        content.append(h("section", { class: "taiga-attachments" },
          h("h3", { text: tl("Attachments") }),
          h("div", { class: "taiga-controls" }, ...attachments.map((file) =>
            buttonLabel(file.name, () => void Bridge.openUrl(file.url))))));
      }
      content.append(h("h3", { text: tl("Taiga comment history") }),
        ...comments.map((comment) => {
          const body = h("div", { class: "md" });
          renderMarkdown(body, comment.text);
          const when = new Date(comment.createdAt);
          const date = Number.isFinite(when.getTime()) ? when.toLocaleString("pt-BR") : "";
          return h("article", { class: "taiga-comment" },
            h("span", { text: date ? `${comment.author} · ${date}` : comment.author }), body);
        }));
      if (!comments.length) content.append(h("div", { class: "taiga-empty", text: tl("No Taiga comments yet") }));
      content.scrollTop = scrollTop;
    }
    syncControls();
  }

  function buttonLabel(label: string, onclick: () => void) {
    return h("button", { type: "button", class: "taiga-btn", text: label, onclick });
  }

  async function read(card: TaigaCard, quiet = false) {
    const request = ++detailRequest;
    reading = true;
    renderDetail();
    try {
      const next = await Bridge.taigaDetail(card);
      if (request === detailRequest) {
        selected = next.card;
        detail = next;
        cards = cards.map((item) => sameCard(item, next.card) ? next.card : item);
      }
    } catch (error) {
      if (request === detailRequest) {
        detail = null;
        if (!quiet && visibility) fail(error);
      }
    } finally {
      if (request === detailRequest) {
        reading = false;
        if (visibility) {
          renderDetail();
          renderList();
        }
      }
    }
  }

  function pick(card: TaigaCard | null) {
    if (card && (busy || (sameCard(card, selected) && (detail !== null || reading)))) return;
    detailRequest++;
    selected = card;
    detail = null;
    reading = false;
    content.scrollTop = 0;
    editor.value = card ? drafts.get(taigaCardKey(card)) ?? "" : "";
    closeEditor();
    renderList();
    renderDetail();
    if (card) {
      say();
      void read(card);
    }
  }

  async function load(keepNote = false) {
    const request = ++listRequest;
    loading = true;
    if (!keepNote) say(t("Reading Taiga queue"));
    renderList();
    try {
      const user = await Bridge.taigaAccount();
      if (request !== listRequest || !visibility) return;
      showAccount(user);
      if (!user) {
        say(t("Connect your account to see the Taiga queue"));
        return;
      }
      const view = await Bridge.taigaList();
      if (request !== listRequest || !visibility) return;
      showAccount(view.account);
      cards = view.cards;
      if (!keepNote) say();
      if (selected) {
        const current = cards.find((card) => sameCard(card, selected));
        if (current && !busy) void read(current);
        else if (!current) pick(null);
      }
    } catch (error) {
      if (request === listRequest && visibility) fail(error);
    } finally {
      if (request === listRequest) {
        loading = false;
        renderList();
      }
    }
  }

  async function accountAction(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    say();
    syncControls();
    try {
      await action();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      renderList();
    }
  }

  async function mutate(action: "claim" | "reply") {
    if (!detail || !account || busy || reading || loading || !visibility) return;
    const card = detail.card;
    const userId = account.id;
    const text = editor.value.trim();
    if (action === "claim" ? !canClaimTaiga(card, account) : !text) return;
    busy = true;
    say();
    syncControls();
    try {
      const result = await (action === "claim" ? Bridge.taigaClaim(card, userId) : Bridge.taigaReply(card, userId, text));
      if (account?.id !== userId) return;
      if (action === "reply") drafts.delete(taigaCardKey(card));
      if (sameCard(card, selected)) {
        detail = result.detail;
        if (action === "reply") {
          editor.value = "";
          closeEditor();
        }
      }
      if (result.detail) {
        const updated = result.detail.card;
        cards = cards.map((row) => sameCard(row, card) ? updated : row);
        if (sameCard(card, selected)) selected = updated;
      }
      if (action === "claim" && filter === "queue") filter = "mine";
      say(action === "claim" ? t("Taiga card claimed") : t("Taiga reply sent"));
      if (!result.detail && visibility) void load(true);
    } catch (error) {
      if (sameCard(card, selected) && account?.id === userId) {
        fail(error);
        if (visibility) void read(card, true);
      }
    } finally {
      busy = false;
      if (visibility) {
        renderList();
        renderDetail();
      }
    }
  }

  return {
    el,
    sync(visible: boolean) {
      if (visible === Boolean(visibility)) return;
      if (visible) {
        visibility = new AbortController();
        void onEvent("taiga-account-changed", () => { if (!busy) void load(); }, visibility.signal);
        void load();
      } else {
        visibility?.abort();
        visibility = null;
        detailRequest++;
        listRequest++;
        reading = false;
        loading = false;
        closeEditor();
      }
    },
  };
}
