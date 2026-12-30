export type Tone = "ok" | "warning" | "danger";
type FormatKey =
  | "duration.days"
  | "duration.hours"
  | "duration.minutes"
  | "resetsIn"
  | "hasReset"
  | "collectedNow"
  | "collectedAgo";
export interface Language {
  locale: string;
  t(key: FormatKey, values?: Record<string, string | number>): string;
}

/** Same thresholds as Paseo's own usage bars. */
export function toneFor(usedPct: number): Tone {
  if (usedPct > 90) return "danger";
  return usedPct >= 70 ? "warning" : "ok";
}

/** The share to show. Used and left always add up to 100, and only a limit that is used up shows as such. */
export function shownPct(usedPct: number, measure: "used" | "left"): number {
  const used = usedPct < 100 ? Math.min(99, Math.round(usedPct)) : Math.round(usedPct);
  return measure === "used" ? used : Math.max(0, 100 - used);
}

export function formatPct(usedPct: number | null, measure: "used" | "left" = "used"): string {
  return usedPct === null ? "—" : `${shownPct(usedPct, measure)}%`;
}

/** Two units at most: "3d 11h", "1h 58m", "12m". */
export function formatDuration(ms: number, { t }: Language): string {
  const total = Math.max(1, Math.floor(ms / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = days > 0 ? 0 : total % 60;
  return [
    days > 0 && t("duration.days", { value: days }),
    hours > 0 && t("duration.hours", { value: hours }),
    minutes > 0 && t("duration.minutes", { value: minutes }),
  ]
    .filter(Boolean)
    .join(" ");
}

/** Short units in every language, like the sidebar's "5h". */
const compact: Language = { locale: "en", t: (key, values) => `${values?.value}${key.charAt("duration.".length)}` };

/** The sidebar's number: the share, or once a limit is used up, the time until it resets. */
export function formatRowValue(usedPct: number | null, resetsAt: string | null, now: number, measure: "used" | "left"): string {
  const wait = Date.parse(resetsAt ?? "") - now;
  return usedPct !== null && usedPct >= 100 && wait > 0 ? formatDuration(wait, compact) : formatPct(usedPct, measure);
}

/** "Sat 12:53 PM", or "Jan 2 12:53 PM" about a week away, where a weekday alone is ambiguous. */
export function formatMoment(iso: string, now: number, { locale }: Language): string {
  const time = new Date(iso);
  const far = Math.abs(time.getTime() - now) > 6 * 86_400_000;
  const day = time.toLocaleDateString(locale, far ? { month: "short", day: "numeric" } : { weekday: "short" });
  return `${day} ${formatClock(time, locale)}`;
}

const formatClock = (time: Date, locale: string) => time.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** A time that is only an estimate: to 10 minutes, or to the hour for a limit of a day or longer. */
export function formatRough(at: number, durationSeconds: number | null, now: number, language: Language): string {
  const step = (durationSeconds ?? 0) < 86_400 ? 10 * 60_000 : 60 * 60_000;
  // Rounded in local time, which is not a whole number of hours from UTC everywhere.
  const offset = new Date(at).getTimezoneOffset() * 60_000;
  const rounded = Math.ceil((at - offset) / step) * step + offset;
  return sameDay(rounded, now) ? formatClock(new Date(rounded), language.locale) : formatMoment(new Date(rounded).toISOString(), now, language);
}

export function formatReset(resetsAt: string | null, now: number, language: Language): string {
  const at = new Date(resetsAt ?? "");
  if (!(at.getTime() > now)) return language.t("hasReset");
  return language.t("resetsIn", {
    duration: formatDuration(at.getTime() - now, language),
    time: sameDay(at.getTime(), now) ? formatClock(at, language.locale) : formatMoment(at.toISOString(), now, language),
  });
}

export function formatCollected(collectedAt: string, now: number, language: Language): string {
  const age = now - Date.parse(collectedAt);
  if (age < 60_000) return language.t("collectedNow");
  return language.t("collectedAgo", { duration: formatDuration(age, language) });
}

export const isStale = (collectedAt: string | null, now: number, staleAfterMs: number): boolean =>
  collectedAt !== null && now - Date.parse(collectedAt) > staleAfterMs;
