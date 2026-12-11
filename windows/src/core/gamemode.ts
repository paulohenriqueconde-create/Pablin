export const GAME_HUD_WIDTH = 434;
export const GAME_HUD_HEIGHT = 30;

export interface GameMetrics {
  fps: number | null;
  fpsSource: "rtss" | "dxgi" | null;
  gpuPercent: number | null;
  gpuCelsius: number | null;
  cpuPercent: number | null;
  cpuCelsius: number | null;
  ramGb: number | null;
  ramPercent: number | null;
}

export interface GameModeSnapshot {
  enabled: boolean;
  revision: number;
  sample: number;
  metrics: GameMetrics;
}

export const GAME_MODE_OFF: GameModeSnapshot = {
  enabled: false, revision: -1, sample: -1,
  metrics: {
    fps: null, fpsSource: null, gpuPercent: null, gpuCelsius: null,
    cpuPercent: null, cpuCelsius: null, ramGb: null, ramPercent: null,
  },
};
