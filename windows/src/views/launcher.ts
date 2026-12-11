import { Bridge } from "../core/bridge";
import { launcherError, launcherName, type LauncherIcon, type LauncherShortcut } from "../core/launcher";
import { State } from "../core/state";
import { language, N_, t } from "../i18n/i18n";
import { h, svg } from "./dom";
import { ICONS } from "./icons";

export function shortcutIcon(icon: LauncherIcon, size = 16): SVGSVGElement {
  switch (icon) {
    case "folder": return svg(ICONS.folder, size);
    case "music": return svg(ICONS.musicNote, size);
    case "terminal": return svg(ICONS.terminal, size, { stroke: 1.7 });
    case "code": return svg(ICONS.code, size, { stroke: 1.7 });
    case "game": return svg(ICONS.gamepad, size, { stroke: 1.7 });
    case "site": return svg(ICONS.globe, size, { stroke: 1.7 });
    default: return svg(ICONS.browser, size, { stroke: 1.7 });
  }
}

export function buildLauncher(collapse: () => void, openSettings: () => void) {
  const grid = h("div", { class: "launcher-grid" });
  const status = h("div", { class: "launcher-status", role: "status", hidden: true });
  const title = h("b");
  const el = h("div", { class: "launcher-card" },
    h("div", { class: "int-head" }, title),
    grid,
    status,
  );
  let last: LauncherShortcut[] | null = null;
  let locale = language();
  let opening = false;

  async function open(id: string) {
    if (opening || !State.showingLauncher) return;
    opening = true;
    status.hidden = true;
    grid.setAttribute("aria-busy", "true");
    try {
      await Bridge.launcherOpen(id);
      if (State.showingLauncher) collapse();
    } catch (error) {
      status.textContent = launcherError(error, N_("Windows could not open this shortcut."));
      status.hidden = false;
    } finally {
      opening = false;
      grid.removeAttribute("aria-busy");
    }
  }

  return {
    el,
    sync() {
      const shortcuts = State.settings.launcher.shortcuts;
      const nextLocale = language();
      if (last === shortcuts && locale === nextLocale) return;
      last = shortcuts;
      locale = nextLocale;
      title.textContent = t("Quick shortcuts");
      status.hidden = true;
      grid.replaceChildren(...shortcuts.map((item) => {
        const name = launcherName(item);
        return h("button", {
          class: "launcher-button", type: "button", title: name, onclick: () => void open(item.id),
        }, shortcutIcon(item.icon), h("span", { text: name }));
      }));
      if (!shortcuts.length) {
        grid.append(h("div", { class: "launcher-empty" },
          h("span", { text: t("No shortcuts yet.") }),
          h("button", { class: "link-btn", text: t("Settings…"), onclick: openSettings }),
        ));
      }
    },
  };
}
