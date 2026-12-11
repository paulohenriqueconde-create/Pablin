import { N_, t } from "../i18n/i18n";

export const LAUNCHER_KINDS = {
  url: N_("Web address"),
  application: N_("Application or shortcut"),
  folder: N_("Folder"),
} as const;
export type LauncherKind = keyof typeof LAUNCHER_KINDS;

export const LAUNCHER_ICONS = {
  browser: N_("Browser"),
  folder: N_("Folder"),
  terminal: N_("Terminal"),
  code: N_("Code"),
  music: N_("Music"),
  game: N_("Game"),
  site: N_("Website"),
} as const;
export type LauncherIcon = keyof typeof LAUNCHER_ICONS;

export interface LauncherShortcut {
  id: string;
  name: string;
  kind: LauncherKind;
  destination: string;
  icon: LauncherIcon;
}

export interface LauncherPreferences {
  enabled: boolean;
  shortcuts: LauncherShortcut[];
}

export function launcherName(shortcut: LauncherShortcut): string {
  if (shortcut.id === "browser" && shortcut.name === "Browser") return t("Browser");
  if (shortcut.id === "file-explorer" && shortcut.name === "File Explorer") return t("File Explorer");
  return shortcut.name;
}

export function launcherError(error: unknown, fallback: string): string {
  switch (error) {
    case "disabled": return t("Quick shortcuts are turned off.");
    case "missingShortcut": return t("This shortcut was removed.");
    case "invalidShortcut": return t("Enter a name for the shortcut.");
    case "invalidUrl": return t("Enter a valid address starting with http:// or https://.");
    case "invalidPath": return t("Enter a full Windows path, such as C:\\Apps\\Example.exe.");
    case "missingPath": return t("The shortcut destination no longer exists.");
    case "wrongPathKind": return t("Choose an existing folder or an .exe or .lnk file matching the type.");
    default: return t(fallback);
  }
}
