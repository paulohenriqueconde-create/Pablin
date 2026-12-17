import { Bridge, onEvent } from "../core/bridge";
import { agendaDateInput, dueAgendaItems, parseAgendaDateInput, type AgendaItem } from "../core/agenda";
import { t, tl } from "../i18n/i18n";
import { h } from "./dom";

const snoozeMinutes = 10;
const dateLabel = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });

interface AgendaOptions {
  compact?: boolean;
  holdOpen?: (on: boolean) => void;
  keyboard?: (on: boolean) => void;
}

export function buildAgenda({ compact = false, holdOpen, keyboard }: AgendaOptions = {}) {
  let items: AgendaItem[] = [];
  let listening: AbortController | null = null;
  let request = 0;
  let busy = false;
  let editing: string | undefined;
  let loaded = false;
  let formOpen = !compact;
  let confirmDelete: string | undefined;
  let reloadPending = false;

  const title = h("input", { id: "agenda-title", required: true, maxlength: 120 });
  const dueAt = h("input", { id: "agenda-time", type: "datetime-local", required: true });
  const note = h("textarea", { id: "agenda-note", rows: 3, maxlength: 1500 });
  const submit = h("button", { type: "submit", class: "agenda-button agenda-primary", text: tl("Save reminder") });
  const cancel = button(tl("Cancel reminder editing"), () => reset());
  cancel.hidden = true;
  const newTitle = h("h2", { text: tl("New reminder") });
  const editTitle = h("h2", { text: tl("Edit reminder") });
  editTitle.hidden = true;
  const feedback = h("p", { class: "agenda-feedback", role: "status" });
  const groups = h("div", { class: "agenda-groups" });
  const form = h("form", { class: "agenda-form" },
    newTitle, editTitle,
    field("agenda-title", tl("Reminder title"), title),
    field("agenda-time", tl("Reminder date and time"), dueAt),
    field("agenda-note", tl("Reminder notes"), note),
    h("div", { class: "agenda-actions" }, submit, cancel),
  );
  form.hidden = !formOpen;
  const add = button(tl("Add reminder"), () => openForm(), true);
  const header = h("header", { class: "agenda-header" }, h("h1", { text: tl("Reminder agenda") }), compact ? add : null);
  const el = h("section", { class: compact ? "agenda-page agenda-compact" : "agenda-page" },
    header,
    feedback,
    h("div", { class: "agenda-columns" }, form, groups),
  );

  function field(id: string, label: ReturnType<typeof tl>, input: HTMLElement) {
    return h("div", { class: "agenda-field" }, h("label", { for: id, text: label }), input);
  }

  function button(label: ReturnType<typeof tl>, action: () => void, primary = false) {
    const el = h("button", { type: "button", class: primary ? "agenda-button agenda-primary" : "agenda-button", text: label });
    el.disabled = busy;
    el.addEventListener("click", action);
    return el;
  }

  function say(message = "", error = false) {
    feedback.textContent = message;
    feedback.classList.toggle("agenda-error", error);
  }

  function fail(error: unknown) {
    say(typeof error === "string" ? error : t("Reminder action failed"), true);
  }

  function reset() {
    editing = undefined;
    newTitle.hidden = false;
    editTitle.hidden = true;
    title.value = "";
    dueAt.value = "";
    note.value = "";
    cancel.hidden = true;
    if (compact && formOpen) {
      formOpen = false;
      form.hidden = true;
      groups.hidden = false;
      header.hidden = false;
      keyboard?.(false);
      holdOpen?.(false);
    }
  }

  function openForm(item?: AgendaItem) {
    say();
    confirmDelete = undefined;
    editing = item?.id;
    newTitle.hidden = Boolean(item);
    editTitle.hidden = !item;
    title.value = item?.title ?? "";
    dueAt.value = item ? agendaDateInput(item.dueAt) : "";
    note.value = item?.note ?? "";
    cancel.hidden = !compact && !item;
    if (compact) {
      formOpen = true;
      form.hidden = false;
      groups.hidden = true;
      header.hidden = true;
      holdOpen?.(true);
      keyboard?.(true);
    }
    title.focus();
  }

  function renderItem(item: AgendaItem, due: boolean) {
    const actions = h("div", { class: "agenda-actions" });
    if (confirmDelete === item.id) {
      actions.append(h("span", { text: tl("Delete this reminder?") }),
        button(tl("Confirm reminder deletion"), () => void change(() => Bridge.agendaDelete(item.id), () => {
          confirmDelete = undefined;
          if (editing === item.id) reset();
        })),
        button(tl("Cancel"), () => { confirmDelete = undefined; render(); }));
    } else {
      if (item.completedAt === null) {
        actions.append(
          button(tl("Complete reminder"), () => void change(() => Bridge.agendaComplete(item.id), () => {
            if (editing === item.id) reset();
          }), due),
          button(tl("Edit reminder"), () => openForm(item)),
          button(tl("Snooze reminder ten minutes"), () => void change(() => Bridge.agendaSnooze(item.id, snoozeMinutes), () => {
            if (editing === item.id) reset();
          })),
        );
      }
      actions.append(button(tl("Remove reminder"), () => {
        confirmDelete = item.id;
        render();
      }));
    }
    return h("article", { class: due ? "agenda-item agenda-item-due" : "agenda-item" },
      h("div", { class: "agenda-item-heading" },
        h("h3", { text: item.title, title: item.title }),
        h("time", { datetime: new Date(item.dueAt).toISOString(), text: dateLabel.format(item.dueAt) }),
      ),
      item.note ? h("p", { class: "agenda-item-note", text: item.note, title: item.note }) : null,
      actions);
  }

  function render() {
    const now = Date.now();
    const due = dueAgendaItems(items, now);
    const upcoming = items.filter((item) => item.completedAt === null && item.dueAt > now)
      .sort((a, b) => a.dueAt - b.dueAt);
    const done = compact ? [] : items.filter((item) => item.completedAt !== null)
      .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
    groups.replaceChildren();
    for (const [label, entries, overdue] of [
      [tl("Reminders due"), due, true], [tl("Upcoming reminders"), upcoming, false], [tl("Completed reminders"), done, false],
    ] as const) {
      if (!entries.length) continue;
      groups.append(h("section", { class: "agenda-group" }, h("h2", { text: label }),
        ...entries.map((item) => renderItem(item, overdue))));
    }
    if (loaded && !due.length && !upcoming.length && !done.length) {
      groups.append(h("p", { class: "agenda-empty", text: compact ? tl("No pending or upcoming reminders") : tl("No saved reminders") }));
    }
    add.disabled = busy;
    submit.disabled = busy;
    cancel.disabled = busy;
  }

  async function reload() {
    if (busy) {
      reloadPending = true;
      return;
    }
    const token = ++request;
    try {
      const next = await Bridge.agendaList();
      if (token !== request || !listening) return;
      items = next;
      loaded = true;
      render();
    } catch (error) {
      if (token === request && listening) fail(error);
    }
  }

  async function change(write: () => Promise<AgendaItem[]>, after?: () => void) {
    if (busy) return;
    busy = true;
    request++;
    render();
    say();
    try {
      items = await write();
      loaded = true;
      after?.();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      render();
      if (reloadPending && listening) {
        reloadPending = false;
        void reload();
      }
    }
  }

  form.addEventListener("keydown", (event) => {
    if (!compact || event.key !== "Escape") return;
    event.stopPropagation();
    if (!busy) reset();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!title.value.trim()) return;
    const timestamp = parseAgendaDateInput(dueAt.value);
    if (timestamp === null) {
      say(t("Enter a valid reminder date and time"), true);
      return;
    }
    const input = { id: editing, title: title.value.trim(), dueAt: timestamp, note: note.value.trim() };
    void change(() => Bridge.agendaSave(input), reset);
  });

  return { el, sync(visible: boolean) {
    if (!visible) {
      if (!listening) return;
      listening.abort();
      listening = null;
      request++;
      reloadPending = false;
      confirmDelete = undefined;
      if (compact) reset();
    } else if (!listening) {
      listening = new AbortController();
      const { signal } = listening;
      void onEvent("agenda-changed", () => void reload(), signal)
        .catch((error) => { if (!signal.aborted) fail(error); })
        .finally(() => { if (!signal.aborted) void reload(); });
    }
  } };
}
