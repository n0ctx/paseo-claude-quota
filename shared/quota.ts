import { z } from "zod";

/** The programs quota is collected from. */
export const HARNESSES = ["claude-code", "codex", "pi"] as const;
export type Harness = (typeof HARNESSES)[number];
/** What the quota is paid by. Codex and Pi can both spend a ChatGPT plan. */
export const SUBSCRIPTIONS = ["claude", "chatgpt"] as const;
export type Subscription = (typeof SUBSCRIPTIONS)[number];

export const replacedSchema = z.object({ usedPct: z.number(), resetsAt: z.iso.datetime() });
export const windowSchema = z.object({
  /** The vendor's name for the limit, with its length where one name covers several. */
  id: z.string(),
  durationSeconds: z.number().nullable(),
  /** Set for a limit on one model or feature. */
  scope: z.string().nullable(),
  usedPct: z.number(),
  resetsAt: z.iso.datetime(),
  observedAt: z.iso.datetime(),
  /** When this number was first seen, for a harness that can write an old one again. */
  since: z.iso.datetime().optional(),
  /** The period before this one, as last seen. Shows whether the vendor ended it early. */
  replaced: replacedSchema.nullable(),
});

/** What one harness on one host last reported about one account. */
export const readingSchema = z.object({
  subscription: z.enum(SUBSCRIPTIONS),
  harness: z.enum(HARNESSES),
  /** Null when the harness does not say which account it uses. */
  key: z.string().nullable(),
  /** The person, for ChatGPT, where one can have several accounts. Missing from older versions. */
  userKey: z.string().nullish(),
  label: z.string(),
  plan: z.string().nullable(),
  windows: z.array(windowSchema),
  /** When the vendor last listed every limit the account has. For ChatGPT, every limit on the whole plan. */
  completeAt: z.iso.datetime().nullable(),
  limitReached: z.object({ at: z.iso.datetime(), resetsAt: z.iso.datetime().nullable() }).nullable(),
  /** The harness sent quota data this plugin could not read. */
  formatChanged: z.boolean(),
  /** The account new sessions run on, where that is known. */
  signedIn: z.boolean(),
});

export type SavedWindow = z.infer<typeof windowSchema>;
export type Reading = z.infer<typeof readingSchema>;

/** A reading with where it came from. */
export interface HostedReading extends Reading {
  /** Null for a host whose plugin is too old to say. */
  hostId?: string | null;
  own?: boolean;
  /** The account follows from the plan and reset time only. */
  inferred?: boolean;
  /** When it was last seen, if numbers that no longer count were left out. */
  seenAt?: number;
}

/** One harness on one host, with the limits whose newest numbers it gave. */
export interface Source {
  harness: Harness;
  hostId: string | null;
  own: boolean;
  inferred: boolean;
  /** The oldest of its open limits, as for the whole account. */
  observedAt: string;
  windows: QuotaWindow[];
}

export interface QuotaWindow extends Omit<SavedWindow, "usedPct" | "resetsAt" | "replaced" | "since"> {
  /** Null once the window has reset: another device may already have used the new one. */
  usedPct: number | null;
  resetsAt: string | null;
  /** When the vendor started this period although the one before had time left. */
  resetEarlyAt: string | null;
  /** Used up at the last reading. "unconfirmed" for a day after its reset time, until a new reading. */
  spent: "yes" | "unconfirmed" | null;
}

export interface Account {
  id: string;
  subscription: Subscription;
  key: string | null;
  userKey: string | null;
  label: string;
  plan: string | null;
  windows: QuotaWindow[];
  /** Newest first. */
  sources: Source[];
  /** The oldest of the open limits on the whole plan, so the time shown never overstates freshness. */
  collectedAt: string | null;
  limitReached: Reading["limitReached"];
  formatChanged: boolean;
  /** Where the numbers shown come from. */
  harnesses: Harness[];
  /** When each harness last reported on the account, also with numbers that are now older or no longer count. */
  reportedAt: Partial<Record<Harness, number>>;
}

const DAY_MS = 86_400_000;
/** How long an expired limit is worth mentioning. */
const FORGET_AFTER_MS = 7 * DAY_MS;
/** Vendors report the same reset a second or so apart. */
const SAME_RESET_MS = 60_000;
/** Less than this is a vendor rounding its times. */
const EARLY_BY_MS = 10 * 60_000;
/** A long reply can report numbers from when it started, after another session saw newer ones. */
export const LATE_BY_MS = 30 * 60_000;
/** How long after its reset time a used-up limit still counts as possibly used up. */
const UNCONFIRMED_MS = DAY_MS;

const time = (iso: string) => Date.parse(iso);
export const sameReset = (a: string, b: string) => Math.abs(time(a) - time(b)) <= SAME_RESET_MS;

/**
 * The period to remember as the one before `next`. An unused limit has no period yet, and vendors
 * then report a new reset each time, so it never counts. The collectors that run in sessions repeat
 * this rule.
 */
export function replacedBy(saved: SavedWindow | undefined, next: Pick<SavedWindow, "resetsAt">): SavedWindow["replaced"] {
  if (!saved) return null;
  if (saved.usedPct === 0 || sameReset(saved.resetsAt, next.resetsAt)) return saved.replaced;
  return { usedPct: saved.usedPct, resetsAt: saved.resetsAt };
}

function resetEarlyAt({ replaced, resetsAt, durationSeconds }: SavedWindow): string | null {
  // A period that started early also ends later than the one it cut short.
  if (!replaced || durationSeconds === null || time(resetsAt) <= time(replaced.resetsAt)) return null;
  const start = time(resetsAt) - durationSeconds * 1000;
  return time(replaced.resetsAt) - start > EARLY_BY_MS ? new Date(start).toISOString() : null;
}

function newestOf<T>(items: T[], at: (item: T) => string | null): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    const value = at(item);
    if (value && (!best || time(value) > time(at(best)!))) best = item;
  }
  return best;
}

/**
 * One account from everything known about it, on any harness and host. The newest reading of each
 * limit wins. Expiry comes last, so an old copy cannot bring back a limit the account no longer has.
 */
export function combine(id: string, readings: [HostedReading, ...HostedReading[]], now: number): Account {
  const newest = new Map<string, { window: SavedWindow; reading: HostedReading }>();
  for (const reading of readings) {
    for (const window of reading.windows) {
      const known = newest.get(window.id);
      if (!known || supersedes(window, known.window)) newest.set(window.id, { window, reading });
    }
  }
  const completeAt = newestOf(readings, (reading) => reading.completeAt)?.completeAt;
  const shown = [...newest.values()].filter(({ window, reading }) => {
    const sinceReset = now - time(window.resetsAt);
    if (sinceReset < 0) return true;
    // ChatGPT reports a limit on one model apart from the plan's own, so its lists never cover those.
    const listed = reading.subscription === "claude" || window.scope === null;
    const dropped = listed && completeAt != null && time(completeAt) > time(window.observedAt);
    return !dropped && sinceReset < FORGET_AFTER_MS;
  });
  // Without an account, a new period can as well mean that someone switched accounts.
  const attributed = readings.filter((reading) => reading.key ?? reading.userKey).flatMap((reading) => reading.windows);
  const early = (shown: SavedWindow) =>
    attributed
      .filter((window) => window.id === shown.id && sameReset(window.resetsAt, shown.resetsAt))
      .map(resetEarlyAt)
      .find((start) => start !== null) ?? null;
  const placed = shown
    .map(({ window, reading }) => {
      const { replaced: _replaced, since: _since, ...rest } = window;
      const open: QuotaWindow = { ...rest, resetEarlyAt: early(window), spent: window.usedPct >= 100 ? "yes" : null };
      const sinceReset = now - time(window.resetsAt);
      if (sinceReset < 0) return { reading, window: open };
      const spent = open.spent && sinceReset < UNCONFIRMED_MS ? ("unconfirmed" as const) : null;
      return { reading, window: { ...open, usedPct: null, resetsAt: null, resetEarlyAt: null, spent } };
    })
    .sort((a, b) => byLength(a.window, b.window));
  const windows = placed.map(({ window }) => window);
  // A reading whose numbers are not shown cannot say anything about the ones that are.
  const sources = readings.filter((reading) => shown.some((entry) => entry.reading === reading));
  const latest = newestOf(shown, ({ window }) => window.observedAt);
  return {
    id,
    subscription: readings[0].subscription,
    key: readings.find((reading) => reading.key)?.key ?? null,
    userKey: readings.find((reading) => reading.userKey)?.userKey ?? null,
    label: readings.find(({ label }) => label)?.label ?? "",
    plan: latest?.reading.plan ?? readings.find(({ plan }) => plan)?.plan ?? null,
    windows,
    sources: sourcesOf(placed),
    collectedAt: collectedAt(windows),
    limitReached: activeLimit(readings, latest?.window.observedAt, now),
    formatChanged: (sources.length > 0 ? sources : readings).some(({ formatChanged }) => formatChanged),
    harnesses: harnessesOf(sources.length > 0 ? sources : readings),
    reportedAt: Object.fromEntries(
      harnessesOf(readings).map((harness) => [harness, Math.max(...readings.filter((r) => r.harness === harness).map((r) => r.seenAt ?? lastSeen(r)))]),
    ),
  };
}

function sourcesOf(placed: { window: QuotaWindow; reading: HostedReading }[]): Source[] {
  const sources = new Map<string, Source>();
  for (const { window, reading } of placed) {
    const { harness, hostId = null, own = false, inferred = false } = reading;
    const id = [harness, hostId, own, inferred].join();
    const source = sources.get(id) ?? { harness, hostId, own, inferred, observedAt: window.observedAt, windows: [] };
    source.windows.push(window);
    sources.set(id, source);
  }
  return [...sources.values()]
    .map((source) => ({ ...source, observedAt: collectedAt(source.windows) ?? source.observedAt }))
    .sort((a, b) => time(b.observedAt) - time(a.observedAt));
}

/**
 * The share of a limit's period that has passed. It follows the clock however old the number is, so
 * that it agrees with the time left shown next to it. Null when there is nothing to compare: a limit
 * without use may not have started, and one that is used up is over.
 */
export function timeShare(window: QuotaWindow, now: number): number | null {
  if (!window.usedPct || window.usedPct >= 100) return null;
  // Another host's clock may be ahead of this one.
  return periodShare(window, Math.max(time(window.observedAt), now));
}

/** The share of a limit's period that has passed at `at`, whatever is known about its use. */
export function periodShare({ resetsAt, durationSeconds }: Pick<QuotaWindow, "resetsAt" | "durationSeconds">, at: number): number | null {
  if (resetsAt === null || durationSeconds === null) return null;
  return Math.min(100, Math.max(0, 100 * (1 - (time(resetsAt) - at) / (durationSeconds * 1000))));
}

/** Before this share of a period has passed, a few busy minutes would decide the whole forecast. */
export const FORECAST_FROM_PCT = 10;
/** A forecast this near to 100% could go either way. */
const CLOSE_PCT = 5;

export interface Forecast {
  /** "close" is within a few points of using all of it. */
  verdict: "enough" | "close" | "short";
  /** The share used by the reset. Above 100 if the limit runs out first. */
  usedPct: number;
  /** When the limit runs out, or would after the reset. */
  runsOutAt: number;
}

/**
 * Where a limit ends up if use goes on as it has so far in this period, taking the last number as
 * still true. Null when it is too early to say.
 */
export function forecast(window: QuotaWindow, now: number): Forecast | null {
  const passed = timeShare(window, now);
  const { usedPct, resetsAt, durationSeconds } = window;
  if (passed === null || passed < FORECAST_FROM_PCT || !usedPct || resetsAt === null || durationSeconds === null) return null;
  const length = durationSeconds * 1000;
  const runsOutAt = time(resetsAt) - length + (length * passed) / usedPct;
  const atReset = (100 * usedPct) / passed;
  const verdict = atReset > 100 + CLOSE_PCT ? "short" : atReset >= 100 - CLOSE_PCT ? "close" : "enough";
  return { verdict, usedPct: atReset, runsOutAt };
}

/** The later one, unless it only repeats a number from before the other was seen, in the same period or a newer one. */
function supersedes(a: SavedWindow, b: SavedWindow): boolean {
  if (time(a.observedAt) <= time(b.observedAt)) return outdated(b, a);
  return !outdated(a, b);
}

const firstSeen = ({ since, observedAt }: SavedWindow) => time(since ?? observedAt);
const outdated = (later: SavedWindow, earlier: SavedWindow) =>
  sameReset(later.resetsAt, earlier.resetsAt)
    ? later.usedPct < earlier.usedPct && firstSeen(later) < time(earlier.observedAt)
    : time(later.resetsAt) < time(earlier.resetsAt) && firstSeen(later) < firstSeen(earlier);

const harnessesOf = (readings: Reading[]) => HARNESSES.filter((harness) => readings.some((r) => r.harness === harness));

/** A refusal holds until its reset, or until a later reply brings numbers again. */
function activeLimit(readings: Reading[], latest: string | undefined, now: number): Reading["limitReached"] {
  const limit = newestOf(readings, ({ limitReached }) => limitReached?.at ?? null)?.limitReached;
  if (!limit || (latest && time(latest) > time(limit.at))) return null;
  const end = limit.resetsAt ? time(limit.resetsAt) : time(limit.at) + FORGET_AFTER_MS;
  return end > now ? limit : null;
}

/** Whether a limit counts as "5 hours" or as "weekly" in the choice of alerts. */
export const isShort = ({ durationSeconds }: Pick<QuotaWindow, "durationSeconds">) => durationSeconds !== null && durationSeconds < DAY_MS / 1000;

/** Shortest first, and limits on everything before limits on one model. */
function byLength(a: QuotaWindow, b: QuotaWindow): number {
  return (
    Number(a.scope !== null) - Number(b.scope !== null) ||
    (a.durationSeconds ?? Infinity) - (b.durationSeconds ?? Infinity) ||
    a.id.localeCompare(b.id)
  );
}

function collectedAt(windows: QuotaWindow[]): string | null {
  const open = windows.filter(({ resetsAt }) => resetsAt !== null);
  // A limit on one model is only reported when that model is used, and shows its own time.
  const general = open.filter(({ scope }) => scope === null);
  if (open.length > 0) return (general.length > 0 ? general : open).map((w) => w.observedAt).sort()[0] ?? null;
  return windows.map(({ observedAt }) => observedAt).sort().at(-1) ?? null;
}

const isSamePeriod = (window: SavedWindow, other: SavedWindow) =>
  other.id === window.id && other.usedPct > 0 && sameReset(other.resetsAt, window.resetsAt);

/**
 * Whether the vendor cut the period of `window` short to start the one of `next`. Not if `window` was
 * seen long after that, which only another account can be.
 */
function wasCutShort(window: SavedWindow, next: SavedWindow): boolean {
  const start = resetEarlyAt(next);
  if (start === null || !next.replaced || !isSamePeriod(window, { ...next, ...next.replaced })) return false;
  return time(window.observedAt) <= time(start) + LATE_BY_MS;
}

/**
 * One reading for each reply that `reading` was put together from. Without an account, only what
 * came in one reply, so at the same time, is certain to belong together: someone may have switched
 * accounts in between.
 */
export function splitReplies(reading: Reading): Reading[] {
  const { windows, completeAt, limitReached } = reading;
  const replies: Reading[] = [];
  const isFrom = (reply: Reading, at: string) => reply.windows.some(({ observedAt }) => observedAt === at);
  const add = (part: Partial<Reading>) => replies.push({ ...reading, windows: [], completeAt: null, limitReached: null, ...part });
  for (const window of windows) {
    const reply = replies.find((each) => isFrom(each, window.observedAt));
    if (reply) reply.windows.push(window);
    else add({ windows: [window] });
  }
  if (completeAt) {
    const reply = replies.find((each) => isFrom(each, completeAt));
    if (reply) reply.completeAt = completeAt;
    else add({ completeAt });
  }
  if (limitReached) {
    const { at, resetsAt } = limitReached;
    const ends = (window: SavedWindow) => resetsAt !== null && window.usedPct > 0 && sameReset(window.resetsAt, resetsAt);
    // A refusal comes without numbers, but it ends when one of that account's limits does.
    const reply = replies.find((each) => isFrom(each, at)) ?? replies.find((each) => each.windows.some(ends));
    if (reply) reply.limitReached = limitReached;
    else add({ limitReached });
  }
  return replies.length > 0 ? replies : [reading];
}

/**
 * Whether a reply without an account comes from the same one as `named`. A limit starts with the
 * first use after a reset, so two accounts on one plan do not share the minute it ends. The period
 * before counts too, if it was cut short, also once its old reset has passed: other limits in the
 * reply can last longer.
 */
export function looksSame(unnamed: Reading, named: Reading, now: number): boolean {
  if (unnamed.subscription !== named.subscription || !unnamed.plan || unnamed.plan !== named.plan) return false;
  return unnamed.windows.some(
    (window) =>
      window.usedPct > 0 &&
      named.windows.some((other) => (time(window.resetsAt) > now && isSamePeriod(window, other)) || wasCutShort(window, other)),
  );
}

/**
 * Whether two replies show two accounts: each was seen in a period of its own after the other one's
 * had begun. One account would have moved on.
 */
export const areApart = (a: Reading, b: Reading): boolean =>
  a.windows.some((window) =>
    b.windows.some((other) => {
      if (window.id !== other.id || !window.usedPct || !other.usedPct || sameReset(window.resetsAt, other.resetsAt)) return false;
      const isAfterStart = (seen: SavedWindow, { resetsAt, durationSeconds }: SavedWindow) =>
        durationSeconds !== null && time(seen.since ?? seen.observedAt) > time(resetsAt) - durationSeconds * 1000 + LATE_BY_MS;
      return isAfterStart(window, other) && isAfterStart(other, window);
    }),
  );

/**
 * What a reply still says about its account, given the other readings of that account. A limit whose
 * period was cut short is over. With one of the whole plan, so is all else in the reply, unless the
 * account is still in the same period.
 */
export function withoutCutShort(reply: Reading, others: readonly Reading[]): Reading {
  const known = others.flatMap(({ windows }) => windows);
  const over = reply.windows.filter((window) => known.some((next) => wasCutShort(window, next)));
  if (over.length === 0) return reply;
  const isAllOver = over.some(({ scope }) => scope === null);
  const { completeAt, limitReached } = reply;
  const isRefusalOver = isAllOver || over.some(({ resetsAt }) => limitReached?.resetsAt && sameReset(resetsAt, limitReached.resetsAt));
  return {
    ...reply,
    windows: reply.windows.filter((window) => !over.includes(window) && (!isAllOver || known.some((other) => isSamePeriod(window, other)))),
    completeAt: isAllOver ? null : completeAt,
    limitReached: isRefusalOver ? null : limitReached,
  };
}

export const hasOpenWindow = ({ windows }: Account) => windows.some(({ resetsAt }) => resetsAt !== null);
export const lastSeen = ({ windows, limitReached }: Pick<Account | Reading, "windows" | "limitReached">) =>
  Math.max(0, ...windows.map(({ observedAt }) => time(observedAt)), limitReached ? time(limitReached.at) : 0);
