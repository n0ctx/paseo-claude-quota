import { useSettings, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { displaySettings, fallbackDisplay, type Display } from "../shared/settings.ts";
import { quotaWatch, type QuotaWindow, type Snapshot } from "../shared/snapshot.ts";

/** The last values per host, so a popover opens with content instead of an empty frame. */
const lastSnapshot = new Map<string, Snapshot>();
const lastDisplay = new Map<string, Display>();

export function useSnapshot(hostId: string): Snapshot | null {
  const [snapshot, setSnapshot] = useState(() => lastSnapshot.get(hostId) ?? null);
  useSubscription(quotaWatch, {}, (next) => {
    lastSnapshot.set(hostId, next);
    setSnapshot(next);
  });
  return snapshot;
}

/** Null until the saved choices are known. */
export function useDisplay(hostId: string): Display | null {
  const settings = useSettings(displaySettings);
  if (settings.status === "ready") lastDisplay.set(hostId, settings.values);
  const last = lastDisplay.get(hostId);
  if (last) return last;
  return settings.status === "loading" ? null : fallbackDisplay;
}

export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A window that resets while on screen has no known usage from then on. */
export const usedNow = ({ usedPct, resetsAt }: QuotaWindow, now: number) =>
  Date.parse(resetsAt ?? "") > now ? usedPct : null;
