// Reads the user's skin folder through Rust and hands the files to the
// collection (skins.ts). Kept apart from skins.ts so that file stays free of the
// bridge and can be tested on its own.

import { Bridge, onEvent } from "../core/bridge";
import { setUserSkins } from "./skins";

let latestRead = 0;

/** Reads <config>/skins/*.json again; files that do not parse are left out. */
export async function loadUserSkins(): Promise<void> {
  const read = ++latestRead;
  const files = await Bridge.userSkins();
  if (!files || read !== latestRead) return;
  const parsed: unknown[] = [];
  for (const text of files) {
    try {
      parsed.push(JSON.parse(text.replace(/^\uFEFF/, "")));
    } catch {
      /* not JSON: skipped */
    }
  }
  setUserSkins(parsed);
}

/** Subscribe before reading so changes made while the webview starts are picked up. */
export async function watchUserSkins(signal?: AbortSignal): Promise<void> {
  if (!signal) {
    const lifetime = new AbortController();
    signal = lifetime.signal;
    window.addEventListener("pagehide", () => lifetime.abort(), { once: true });
  }
  if (signal.aborted) return;
  let timer: number | undefined;
  signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  await onEvent("user-skins-changed", () => {
    // One copy or save can send several notifications while the file is being written.
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void loadUserSkins(), 120);
  }, signal);
  if (!signal.aborted) await loadUserSkins();
}
