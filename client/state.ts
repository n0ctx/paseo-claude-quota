import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { displaySettings, fallbackDisplay, type Display } from "../shared/settings.ts";
import { setLanguage, type Snapshot } from "../shared/snapshot.ts";
import { viewQuota, type Pinned, type Section } from "../shared/view.ts";
import { useMessages } from "./messages.ts";
import { allReadings, onReadings, ownReading } from "./readings.ts";

/** The last values per host, so a popover opens with content instead of an empty frame. */
const lastDisplay = new Map<string, Display>();

export interface Quota {
  snapshot: Snapshot;
  sections: Section[];
  /** When the sections were worked out. A limit that has reset since then has no known usage. */
  now: number;
}

/** This host's quota, with newer or missing readings filled in from other connected hosts. */
export function useQuota(pinned?: Pinned): Quota | null {
  const all = useSyncExternalStore(onReadings, allReadings, allReadings);
  const now = useNow();
  return useMemo(() => {
    const snapshot = ownReading();
    // A reading can arrive after the last tick.
    const at = Math.max(now, Date.now());
    return snapshot && { snapshot, sections: viewQuota(snapshot, all, at, pinned), now: at };
  }, [all, now, pinned]);
}

/** Null until the saved choices are known. */
export function useDisplay(hostId: string): Display | null {
  const settings = useSettings(displaySettings);
  if (settings.status === "ready") lastDisplay.set(hostId, settings.values);
  const last = lastDisplay.get(hostId);
  if (last) return last;
  return settings.status === "loading" ? null : fallbackDisplay;
}

/** Tells the host which language its notifications should be in: the one of the app used last. */
export function useSharedLanguage(): void {
  const { locale } = useMessages();
  const share = useRpc(setLanguage);
  useEffect(() => {
    share({ locale }).catch((error: unknown) => console.error("Could not share the language", error));
  }, [locale]);
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
