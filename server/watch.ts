import { mkdirSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { Snapshot } from "../shared/snapshot.ts";

const SETTLE_MS = 150;
/** Catches a failed watcher, window resets, account switches and config edits, which do not touch the data directory. */
const RECHECK_MS = 30_000;

/** Sends the snapshot now and whenever it changes. Returns the cleanup. */
export function watchSnapshot(
  dataDir: string,
  read: () => Promise<Snapshot>,
  push: (snapshot: Snapshot) => void,
  /** Calls back on changes outside the data directory. Returns the cleanup. */
  onOtherChange: (listener: () => void) => () => void = () => () => {},
): () => void {
  const directory = path.join(dataDir, "accounts");
  let stopped = false;
  let last = "";
  let settle: NodeJS.Timeout | undefined;

  const check = async () => {
    try {
      const snapshot = await read();
      const text = JSON.stringify(snapshot);
      if (stopped || text === last) return;
      last = text;
      push(snapshot);
    } catch (error) {
      console.error("Could not read saved Claude quota", error);
    }
  };
  // One at a time, so a slow check cannot send an older state after a newer one.
  let queue = Promise.resolve();
  const schedule = () => void (queue = queue.then(check));
  let watcher: FSWatcher | undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    watcher = watch(directory, () => {
      clearTimeout(settle);
      settle = setTimeout(schedule, SETTLE_MS);
    });
    watcher.on("error", (error) => console.error("Stopped watching saved Claude quota", error));
  } catch (error) {
    console.error("Could not watch saved Claude quota; checking every 30 seconds", error);
  }
  const recheck = setInterval(schedule, RECHECK_MS);
  const ignoreOther = onOtherChange(schedule);
  schedule();

  return () => {
    stopped = true;
    ignoreOther();
    clearTimeout(settle);
    clearInterval(recheck);
    watcher?.close();
  };
}
