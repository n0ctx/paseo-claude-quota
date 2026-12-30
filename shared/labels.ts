import { formatRough, shownPct, type Language } from "./format.ts";
import type en from "./locales/en.ts";
import type { Account, Forecast, Harness, QuotaWindow, Source, Subscription } from "./quota.ts";
import type { Display } from "./settings.ts";

type Keys<T> = { [K in keyof T & string]: T[K] extends string ? K : `${K}.${Keys<T[K]>}` }[keyof T & string];
/** Gives a message in the reader's language. The app and the host each have their own way to do so. */
export type Translate = (key: Keys<typeof en>, values?: Record<string, string | number>) => string;

/** Product names, the same in every language. */
export const SUBSCRIPTION_NAMES: Record<Subscription, string> = { claude: "Claude", chatgpt: "ChatGPT" };
export const HARNESS_NAMES: Record<Harness, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;
const WEEK_S = 7 * DAY_S;

/** "5h", "wk". Limits without a length get none. */
export function shortName({ durationSeconds: seconds }: QuotaWindow, t: Translate): string {
  if (seconds === null) return "";
  if (seconds === WEEK_S) return t("limits.weekShort");
  if (seconds % DAY_S === 0) return `${seconds / DAY_S}d`;
  return seconds % HOUR_S === 0 ? `${seconds / HOUR_S}h` : `${Math.round(seconds / 60)}m`;
}

export function longName({ durationSeconds: seconds, scope, id }: QuotaWindow, t: Translate): string {
  const length =
    seconds === null
      ? null
      : seconds === WEEK_S
        ? t("limits.week")
        : seconds % DAY_S === 0
          ? t("limits.days", { value: seconds / DAY_S })
          : t("limits.hours", { value: Math.round((seconds / HOUR_S) * 10) / 10 });
  return [scope, length].filter(Boolean).join(" · ") || id;
}

/** At most two for the sidebar, which has no room to say that a limit is on one model only. */
export function rowWindows(windows: QuotaWindow[], choice: Display["sidebarLimits"]): QuotaWindow[] {
  const general = windows.filter(({ scope }) => scope === null);
  const [shortest] = general;
  const longest = general.at(-1);
  const picked = { both: [shortest, longest], shortest: [shortest], longest: [longest] }[choice];
  return [...new Set(picked)].filter((window) => window !== undefined);
}

export interface HostName {
  label: string;
  online: boolean;
}

/**
 * Where numbers came from, without what is plain already: the limits of the only source, the only
 * harness of a subscription, and the only host.
 */
export function sourceParts(
  { harness, hostId, own, inferred, windows }: Source,
  { subscription, sources }: Account,
  hostOf: (hostId: string | null, own: boolean) => HostName | null,
  t: Translate,
): string[] {
  const host = hostOf(hostId, own);
  const limits = windows.map((window) => window.scope ?? (shortName(window, t) || window.id));
  return [
    sources.length > 1 ? [...new Set(limits)].join(", ") : null,
    subscription === "claude" ? null : HARNESS_NAMES[harness],
    host?.label,
    host && !host.online ? t("offline") : null,
    inferred ? t("inferred") : null,
  ].filter((part) => part != null);
}

/** The limits on one model or feature that are used up. Null when a whole-plan limit is, which says more. */
export function spentScopes({ windows }: Pick<Account, "windows">): QuotaWindow[] {
  if (windows.some(({ scope, spent }) => scope === null && spent === "yes")) return [];
  return windows.filter(({ scope, spent }) => scope !== null && spent !== null);
}

/** What a limit comes to at this rate, in a few words that stand below its reset time. */
export function forecastNote(
  { verdict, usedPct, runsOutAt }: Forecast,
  { durationSeconds }: QuotaWindow,
  measure: Display["measure"],
  now: number,
  language: Language & { t: Translate },
): string {
  const { t } = language;
  if (verdict === "short") return t("forecast.short", { time: formatRough(runsOutAt, durationSeconds, now, language) });
  if (verdict === "close") return t("forecast.close");
  return t(`forecast.${measure}`, { value: shownPct(usedPct, measure) });
}
