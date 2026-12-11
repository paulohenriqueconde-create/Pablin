export interface SystemVolume {
  level: number;
  muted: boolean;
}

export interface SystemControls {
  wifi: { enabled: boolean | null; connected: boolean; ssid: string | null } | null;
  bluetooth: { enabled: boolean | null; connected: number | null } | null;
  volume: SystemVolume | null;
  battery: { level: number; pluggedIn: boolean } | null;
}

export const FOCUS_SETTINGS_URI = "ms-settings:quiethours";
export type WindowsSettingsUri = typeof FOCUS_SETTINGS_URI | "ms-settings:network-wifi" | "ms-settings:bluetooth";
