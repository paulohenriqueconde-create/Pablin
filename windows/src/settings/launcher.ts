import { Bridge } from "../core/bridge";
import {
  LAUNCHER_ICONS, LAUNCHER_KINDS, launcherError, launcherName,
  type LauncherIcon, type LauncherKind, type LauncherPreferences, type LauncherShortcut,
} from "../core/launcher";
import { N_, t } from "../i18n/i18n";
import { h } from "../views/dom";
import { shortcutIcon } from "../views/launcher";

interface LauncherSettingsHost {
  preferences(): LauncherPreferences;
  save(next: LauncherPreferences): Promise<void>;
  toggle(on: boolean, change: (on: boolean) => void): HTMLElement;
  setSwitch(el: HTMLElement, on: boolean): void;
}

export function launcherSection(host: LauncherSettingsHost) {
  let editingId: string | null = null;
  let editorVersion = 0;
  let busy = false;
  let picking = false;
  let rendered: LauncherShortcut[] | null = null;

  const showLabel = t("Show quick shortcuts in the island");
  const show = host.toggle(host.preferences().enabled, (enabled) => {
    void change(() => ({ ...host.preferences(), enabled }));
  }) as HTMLButtonElement;
  show.setAttribute("aria-label", showLabel);
  const list = h("div", { class: "launcher-settings-list" });
  const feedback = h("div", { class: "hint", role: "status", hidden: true });
  const add = h("button", { type: "button", text: t("Add shortcut"), onclick: () => edit(null) });
  const restore = h("button", { type: "button", text: t("Restore default shortcuts"), onclick: () => void restoreDefaults() });

  const name = h("input", { id: "launcher-name", type: "text", required: true }) as HTMLInputElement;
  const kind = h("select", { id: "launcher-kind" }, ...Object.entries(LAUNCHER_KINDS).map(([value, label]) =>
    h("option", { value, text: t(label) }))) as HTMLSelectElement;
  const destination = h("input", { id: "launcher-destination", class: "launcher-destination", type: "text", required: true }) as HTMLInputElement;
  const pick = h("button", { type: "button", onclick: () => void pickDestination() }) as HTMLButtonElement;
  const icon = h("select", { id: "launcher-icon" }, ...Object.entries(LAUNCHER_ICONS).map(([value, label]) =>
    h("option", { value, text: t(label) }))) as HTMLSelectElement;
  const preview = h("span", { class: "launcher-icon-preview", "aria-hidden": "true" });
  const submit = h("button", { type: "submit", class: "primary", text: t("Save") }) as HTMLButtonElement;
  const cancel = h("button", { type: "button", text: t("Cancel"), onclick: closeEditor }) as HTMLButtonElement;
  const editor = h("form", { class: "launcher-editor", hidden: true },
    h("div", { class: "row" }, h("label", { for: name.id, text: t("Name") }), name),
    h("div", { class: "row" }, h("label", { for: kind.id, text: t("Type") }), kind),
    h("div", { class: "row" }, h("label", { for: destination.id, text: t("Destination") }), destination, pick),
    h("div", { class: "row" }, h("label", { for: icon.id, text: t("Icon") }), icon, preview),
    h("div", { class: "row" }, submit, cancel),
  );
  const section = h("section", { "data-anchor": "shortcuts.launcher" },
    h("h2", { text: t("Quick shortcuts") }),
    h("div", { class: "row" }, h("label", { text: showLabel }), show),
    list,
    h("div", { class: "row" }, add, restore),
    editor, feedback,
  );

  function refreshFields() {
    const selected = kind.value as LauncherKind;
    destination.placeholder = selected === "url" ? "https://example.com" :
      selected === "folder" ? "C:\\Projects" : "C:\\Apps\\Example.exe";
    pick.hidden = selected === "url";
    pick.textContent = selected === "folder" ? t("Choose a folder") : t("Choose an application");
    preview.replaceChildren(shortcutIcon(icon.value as LauncherIcon, 18));
  }

  function closeEditor() {
    editorVersion++;
    editor.hidden = true;
    feedback.hidden = true;
  }

  function edit(item: LauncherShortcut | null) {
    if (busy) return;
    editorVersion++;
    editingId = item?.id ?? null;
    name.value = item ? launcherName(item) : "";
    kind.value = item?.kind ?? "url";
    destination.value = item?.destination ?? "";
    icon.value = item?.icon ?? "browser";
    editor.hidden = false;
    feedback.hidden = true;
    refreshFields();
    name.focus();
  }

  async function pickDestination() {
    const selected = kind.value as LauncherKind;
    if (selected === "url" || busy || picking) return;
    const version = editorVersion;
    picking = true;
    sync();
    try {
      const path = await Bridge.launcherPick(selected);
      if (path && version === editorVersion && kind.value === selected) destination.value = path;
    } finally {
      picking = false;
      sync();
    }
  }

  async function change(next: () => LauncherPreferences | Promise<LauncherPreferences>, after?: () => void) {
    if (busy) return;
    busy = true;
    feedback.hidden = true;
    sync();
    try {
      await host.save(await next());
      after?.();
    } catch (error) {
      feedback.textContent = launcherError(error, N_("Could not save quick shortcuts."));
      feedback.hidden = false;
    } finally {
      busy = false;
      sync();
    }
  }

  async function restoreDefaults() {
    await change(async () => {
      const defaults = await Bridge.launcherDefaults();
      const ids = new Set(defaults.map(({ id }) => id));
      const prefs = host.preferences();
      return { ...prefs, shortcuts: [...defaults, ...prefs.shortcuts.filter(({ id }) => !ids.has(id))] };
    }, closeEditor);
  }

  function remove(id: string) {
    void change(() => {
      const prefs = host.preferences();
      return { ...prefs, shortcuts: prefs.shortcuts.filter((item) => item.id !== id) };
    }, () => { if (editingId === id) closeEditor(); });
  }

  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy || picking) return;
    const item: LauncherShortcut = {
      id: editingId ?? crypto.randomUUID(),
      name: name.value.trim(),
      kind: kind.value as LauncherKind,
      destination: destination.value.trim(),
      icon: icon.value as LauncherIcon,
    };
    void change(() => {
      const prefs = host.preferences();
      const shortcuts = editingId === null ? [...prefs.shortcuts, item] :
        prefs.shortcuts.map((entry) => entry.id === editingId ? item : entry);
      return { ...prefs, shortcuts };
    }, closeEditor);
  });
  kind.addEventListener("change", refreshFields);
  icon.addEventListener("change", refreshFields);

  function sync() {
    const prefs = host.preferences();
    host.setSwitch(show, prefs.enabled);
    show.disabled = busy;
    add.disabled = busy;
    restore.disabled = busy;
    for (const field of [name, kind, destination, icon, cancel]) field.disabled = busy;
    pick.disabled = busy || picking;
    submit.disabled = busy || picking;
    if (rendered === prefs.shortcuts) return;
    rendered = prefs.shortcuts;
    list.replaceChildren(...prefs.shortcuts.map((item) => h("div", { class: "launcher-settings-item" },
      h("div", { class: "row" },
        h("span", { class: "launcher-icon-preview", "aria-hidden": "true" }, shortcutIcon(item.icon)),
        h("strong", { text: launcherName(item) }),
        h("span", { class: "spacer" }),
        h("button", { type: "button", text: t("Edit"), onclick: () => edit(item) }),
        h("button", { type: "button", class: "danger", text: t("Remove"), onclick: () => remove(item.id) }),
      ),
      h("code", { text: item.destination }),
    )));
    if (!prefs.shortcuts.length) list.append(h("div", { class: "hint", text: t("No shortcuts yet.") }));
  }

  sync();
  return { section, sync };
}
