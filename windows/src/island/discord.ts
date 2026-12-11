import { Bridge, IS_TAURI } from "../core/bridge";
import { DISCORD_ID, Discord, type DiscordNotice } from "../core/discord";
import { Sound } from "../core/sound";
import { State } from "../core/state";

const POLL_INTERVAL_MS = 4_000;
const QUIET_INTERVAL_MS = 12_000;
const UNAVAILABLE_INTERVAL_MS = 20_000;

export function registerDiscordHandlers(island: {
  showNotificationPreview(source: typeof DISCORD_ID, sender: string, preview: string): void;
}) {
  if (!IS_TAURI || State.os !== "windows") return;

  let enabled = false;
  let polling = false;
  let generation = 0;
  let busy = false;
  let timer: number | null = null;
  let scheduledInterval = 0;
  let revision: string | null = null;
  let monitoredSince = 0;
  const seen = new Map<string, number>();

  function interval() {
    const open = State.mode === "expanded" && State.view === "overview" &&
      State.focusTask?.id === DISCORD_ID && !State.visibleOverviewPanel;
    if (open) return POLL_INTERVAL_MS;
    if (!Discord.status?.running && Discord.status?.access !== "allowed") return UNAVAILABLE_INTERVAL_MS;
    return State.muteGameNotifications ? QUIET_INTERVAL_MS : POLL_INTERVAL_MS;
  }

  async function refresh() {
    if (!polling || busy) return;
    busy = true;
    const started = generation;
    const startedAt = performance.now();
    try {
      const snapshot = await Bridge.discordSnapshot(revision);
      if (!snapshot || started !== generation) return;
      revision = snapshot.revision;
      const incoming = snapshot.notices === null ? null : applyNotices(snapshot.notices);
      const statusChanged = snapshot.status.access !== Discord.status?.access ||
        snapshot.status.running !== Discord.status?.running;
      if (statusChanged) {
        Discord.status = snapshot.status;
      }
      if (snapshot.notices !== null || statusChanged) State.notify();
      if (incoming && !State.muteGameNotifications) {
        if (State.settings.discord.sound && State.settings.soundEnabled) {
          void Sound.preload().then(() => {
            if (started === generation && !State.paused && !State.muteGameNotifications && State.settings.discord.sound && State.settings.soundEnabled) {
              Sound.play("pop");
            }
          });
        }
        if (State.settings.discord.alerts) island.showNotificationPreview(DISCORD_ID, incoming.title, incoming.body);
      }
    } finally {
      busy = false;
      if (polling) {
        if (started !== generation) void refresh();
        else {
          // Skip ticks that fell during the query. Keep normal alerts responsive.
          scheduledInterval = interval();
          const delay = scheduledInterval - ((performance.now() - startedAt) % scheduledInterval);
          timer = window.setTimeout(() => {
            timer = null;
            void refresh();
          }, delay);
        }
      }
    }
  }

  function applyNotices(notices: DiscordNotice[]): DiscordNotice | null {
    const previous = new Set(Discord.notices.map(({ id }) => id));
    const unread = new Set<string>();
    let incoming: DiscordNotice | null = null;
    const visible = notices.filter(({ id }) => !Discord.dismissed.has(id));
    for (const notice of visible) {
      const { id, createdAt } = notice;
      if (!previous.has(id) || Discord.unread.has(id)) unread.add(id);
      // Keep seen IDs through a temporary empty snapshot, without retaining
      // old messages that could never show a banner or play a sound.
      if (createdAt < monitoredSince || seen.has(id)) continue;
      seen.set(id, createdAt);
      if (!incoming || createdAt > incoming.createdAt) incoming = notice;
    }
    if (seen.size > 512) {
      const chronological = [...seen].sort((a, b) => a[1] - b[1]);
      for (const [id, createdAt] of chronological.slice(0, seen.size - 384)) {
        monitoredSince = Math.max(monitoredSince, createdAt + 1);
        seen.delete(id);
      }
    }
    Discord.unread = unread;
    Discord.notices = visible;
    return incoming;
  }

  function sync() {
    const nextEnabled = State.settings.discord.monitor && State.settings.activeIntegrations.includes(DISCORD_ID);
    const nextPolling = nextEnabled && !State.paused;
    if (nextEnabled === enabled && nextPolling === polling) {
      if (polling && timer !== null && interval() < scheduledInterval) {
        window.clearTimeout(timer);
        timer = null;
        void refresh();
      }
      return;
    }
    generation++;
    polling = nextPolling;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    if (enabled !== nextEnabled) {
      enabled = nextEnabled;
      revision = null;
      seen.clear();
      if (enabled) monitoredSince = Date.now();
      else {
        Discord.status = null;
        Discord.notices = [];
        Discord.unread.clear();
        State.notify();
      }
    }
    if (polling) void refresh();
  }

  State.subscribe(sync);
  sync();
}
