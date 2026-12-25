import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { displaySettings, fallbackDisplay, type Display } from "../shared/settings.ts";
import type { QuotaWindow } from "../shared/snapshot.ts";
import { withNewest, type MergedSnapshot } from "./newest.ts";
import { allReadings, onReadings, ownReading } from "./readings.ts";

/** The last values per host, so a popover opens with content instead of an empty frame. */
const lastDisplay = new Map<string, Display>();

/** This host's snapshot, with newer or missing readings filled in from other connected hosts. */
export function useSnapshot(): MergedSnapshot | null {
  const all = useSyncExternalStore(onReadings, allReadings, allReadings);
  return useMemo(() => {
    const own = ownReading();
    return own && withNewest(own, all);
  }, [all]);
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
