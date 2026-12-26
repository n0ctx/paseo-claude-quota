import type { PluginClientContext } from "@getpaseo/plugin/client";
import { quotaWatch, type Snapshot } from "../shared/snapshot.ts";

const RETRY_MS = 30_000;
/** Paseo evaluates this module once per host, so this stands for the host it came from. */
const HOST = Symbol("host");

/**
 * Paseo runs this plugin's client once per connected host, in one app. The copies share their
 * snapshots here, in memory only. Change the version when the snapshot's shape changes, because
 * hosts can run different plugin versions.
 */
const SHARED = Symbol.for("claude-quota.readings.v2");

interface Readings {
  byHost: Map<symbol, Snapshot>;
  /** Replaced on every change, so React can compare it. */
  all: readonly Snapshot[];
  listeners: Set<() => void>;
}

const holder = globalThis as { [SHARED]?: Readings };
const readings: Readings = (holder[SHARED] ??= { byHost: new Map(), all: [], listeners: new Set() });

function changed() {
  readings.all = [...readings.byHost.values()];
  for (const listener of readings.listeners) listener();
}

/** Follows this host's readings until the returned cleanup runs. */
export function watchReadings(client: Pick<PluginClientContext, "subscribe">): () => void {
  let release = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const start = () => {
    // Paseo restores subscriptions after a reconnect, but gives up when that fails.
    const retry = () => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(start, RETRY_MS);
    };
    const handle = client.subscribe(
      quotaWatch,
      {},
      (snapshot) => {
        readings.byHost.set(HOST, snapshot);
        changed();
      },
      { onClosed: retry },
    );
    release = () => void handle();
    handle.ready.catch(retry);
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    release();
    if (readings.byHost.delete(HOST)) changed();
  };
}

export const allReadings = () => readings.all;
export const ownReading = () => readings.byHost.get(HOST) ?? null;

export function onReadings(listener: () => void): () => void {
  readings.listeners.add(listener);
  return () => void readings.listeners.delete(listener);
}
