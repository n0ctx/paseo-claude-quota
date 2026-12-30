import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { replacedBy, sameReset, type Reading, type SavedWindow } from "../shared/quota.ts";
import { readModelProviders } from "./codex-config.ts";
import { chatgptPlan, chatgptWindow } from "./store.ts";

/** A weekly limit cannot be open in a file untouched for longer. */
const LOOK_BACK_MS = 7 * 86_400_000;
const MAX_FILES = 500;
const CHUNK_BYTES = 1024 * 1024;
/** Longer lines hold images or pasted files, never quota. */
const MAX_LINE_BYTES = 1024 * 1024;
/** A long reply can report numbers from when it started, after another session saw newer ones. */
const LATE_BY_MS = 30 * 60_000;
/** How soon after its creation a session is still on the account that created it. */
const NEW_MS = 30 * 60_000;
/** How often known files are checked for more, and how often new files are looked for. */
const CHECK_MS = 3_000;
const FIND_MS = 15_000;

const metaSchema = z.object({
  id: z.string(),
  timestamp: z.iso.datetime(),
  model_provider: z.string().nullish(),
  creator_account_id: z.string().nullish(),
  creator_user_id: z.string().nullish(),
  forked_from_id: z.string().nullish(),
});
/** Seconds. A larger number is another unit, and makes a date that nothing else can read. */
const MAX_RESET = 1e11;
const slotSchema = z.object({
  used_percent: z.number().min(0),
  window_minutes: z.number().positive(),
  resets_at: z.number().min(0).max(MAX_RESET),
});
const limitsSchema = z.object({
  limit_id: z.string().nullish(),
  plan_type: z.string().nullish(),
  primary: z.unknown().optional(),
  secondary: z.unknown().optional(),
});

interface SessionFile {
  file: string;
  home: string;
}

interface Session {
  home: string;
  /** Null for a file that says nothing about a ChatGPT plan. */
  meta: { id: string; createdAt: number; account: string | null; userKey: string | null } | null;
  offset: number;
  /** False in a fork until its own part starts. What comes before was copied from the parent. */
  own: boolean;
  /** Refused before any numbers, after which people switch to another account. */
  refused: boolean;
  /** When numbers of another account than the one that created the session came in. Null if the last ones fit. */
  movedAt: string | null;
  /** The last numbers of each limit in this file. */
  last: Map<string, SavedWindow>;
}

interface Observation {
  session: Session;
  at: string;
  plan: string | null;
  windows: { window: SavedWindow; repeated: boolean }[];
  /** The session's first numbers, so most likely those of the account that created it. */
  first: boolean;
  limitReached: boolean;
  unreadable: boolean;
  /** Lists every limit of the plan, so one that is missing is gone. */
  complete: boolean;
}

/** Times in milliseconds, or Infinity for never. `nextAt` is the first one after the session itself. */
interface Others {
  firstAt: number;
  nextAt: number;
}

interface Known {
  userKey: string | null;
  plan: string | null;
  planAt: string;
  windows: Map<string, SavedWindow>;
  /** When the period before the one in `windows` was last seen. */
  replacedSeenAt: Map<string, string>;
  completeAt: string | null;
  limitReached: Reading["limitReached"];
  formatChanged: boolean;
  formatAt: string;
}

/**
 * ChatGPT quota from the session files Codex writes. They hold private chat, so only the lines named
 * in `readLine` are parsed and only their quota fields leave this module. Nothing is saved: the
 * files are the record.
 */
export class CodexQuota {
  /** By `idOf`, because archiving a session moves its file. */
  private readonly sessions = new Map<string, Session>();
  /** What each home's `config.toml` says about each model provider it names. */
  private readonly providers = new Map<string, Map<string, boolean>>();
  /** Whether everything known has to be worked out again from the files. */
  private outdated = false;
  private readonly known = new Map<string, Known>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();
  private ignoreBefore = 0;
  private recent: readonly SessionFile[] = [];
  /** Whether a folder with sessions is there but could not be read. */
  failed = false;
  /** Whether the first scan is over. Before that, a missing number says nothing. */
  scanned = false;

  /** Reads the sessions of the last week, or what was added to them since. */
  async scan(homes: readonly string[], now = Date.now()): Promise<void> {
    await this.enqueue(async () => {
      const readable = await Promise.all(homes.flatMap(sessionsDirs).map((directory) => readdir(directory).then(() => true, isMissing)));
      this.failed = readable.includes(false);
      for (const home of homes) await this.readProviders(home);
      const found = (await Promise.all(homes.map((home) => recentFiles(home, now)))).flat();
      found.sort((a, b) => b.modifiedAt - a.modifiedAt);
      // Two copies of a session would each start it over, so only the newer one counts.
      const ids = new Set<string>();
      this.recent = found.filter((each) => !ids.has(idOf(each)) && ids.add(idOf(each))).slice(0, MAX_FILES);
      await this.read(this.recent);
    }).finally(() => (this.scanned = true));
  }

  /** Reads what was added to the files the last scan found. */
  async update(): Promise<void> {
    await this.enqueue(() => this.read(this.recent));
  }

  /** Hides everything up to `at`. It still counts for telling accounts apart, as it does after a restart. */
  async ignore(at: number): Promise<void> {
    await this.enqueue(async () => {
      this.ignoreBefore = Math.max(this.ignoreBefore, at);
      this.notify();
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  readings(): Reading[] {
    const isShown = (at: string) => Date.parse(at) > this.ignoreBefore;
    return [...this.known].flatMap(([key, known]): Reading[] => {
      const windows = [...known.windows.values()].flatMap((window) => {
        const seenAt = known.replacedSeenAt.get(window.id);
        const replaced = seenAt && isShown(seenAt) ? window.replaced : null;
        return isShown(window.observedAt) ? [{ ...window, replaced }] : [];
      });
      const limitReached = known.limitReached && isShown(known.limitReached.at) ? known.limitReached : null;
      const formatChanged = known.formatChanged && isShown(known.formatAt);
      if (windows.length === 0 && !limitReached && !formatChanged) return [];
      return [
        {
          subscription: "chatgpt",
          harness: "codex",
          key: key || null,
          userKey: known.userKey,
          label: "",
          plan: chatgptPlan(known.plan),
          windows,
          completeAt: known.completeAt,
          limitReached,
          formatChanged,
          signedIn: false,
        },
      ];
    });
  }

  /**
   * The account that created the newest session in this home, which is most likely the one signed in.
   * Null if an older session has moved to an unknown account since.
   */
  currentAccount(home: string): string | null {
    const sessions = [...this.sessions.values()].filter((session) => session.home === home);
    let newest: Session["meta"] = null;
    for (const { meta } of sessions) if (meta && meta.createdAt > (newest?.createdAt ?? 0)) newest = meta;
    const createdAt = newest?.createdAt ?? 0;
    return sessions.some(({ movedAt }) => movedAt && Date.parse(movedAt) > createdAt) ? null : (newest?.account ?? null);
  }

  /**
   * A provider that is gone keeps its last meaning, because sessions that are open go on using it.
   * With any other change, sessions may count that did not before, or the other way round.
   */
  private async readProviders(home: string): Promise<void> {
    const known = this.providers.get(home) ?? new Map<string, boolean>();
    this.providers.set(home, known);
    for (const [name, isOpenAi] of await readModelProviders(home)) {
      if ((known.get(name) ?? false) !== isOpenAi) this.outdated = true;
      known.set(name, isOpenAi);
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private async read(files: readonly SessionFile[]): Promise<void> {
    const observations: Observation[] = [];
    const { outdated } = this;
    if (outdated) this.sessions.clear();
    this.outdated = false;
    for (const { file, home } of files) {
      try {
        // Not spread into one call: a long session has more of them than a call can take.
        for (const observation of await this.readFile(file, home)) observations.push(observation);
      } catch (error) {
        // Codex may have just moved the file to its archive. A path would name the user, so leave it out.
        if (!isMissing(error)) console.error("Could not read a Codex session file", (error as Error).name);
      }
    }
    // Only now, so that nothing seems to be gone while the files are read.
    if (outdated) this.known.clear();
    observations.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const others = new Map([...new Set(observations.map(({ session }) => session))].map((session) => [session, this.othersOf(session)]));
    for (const observation of observations) this.apply(observation, others.get(observation.session)!);
    this.scanned = true;
    if (observations.length > 0 || outdated) this.notify();
  }

  private async readFile(file: string, home: string): Promise<Observation[]> {
    const size = await sizeOf(file);
    const id = idOf({ file, home });
    let session = this.sessions.get(id);
    if (session && size === session.offset) return [];
    // A shorter file was replaced, so nothing known about it holds.
    if (!session || size < session.offset) {
      const first = await firstLine(file, size);
      if (!first) return [];
      session = startSession(home, first, this.providers.get(home));
      this.sessions.set(id, session);
    }
    if (!session.meta) {
      session.offset = size;
      return [];
    }
    const observations: Observation[] = [];
    const current = session;
    // From the start, because only the earlier numbers show whether the last ones are of the same account.
    current.offset = await readLines(file, current.offset, size, (line) => {
      const observation = readLine(line, current);
      if (!observation) return;
      if (repeats(observations.at(-1), observation)) observations.pop();
      observations.push(observation);
    });
    return observations;
  }

  private apply(observation: Observation, others: Others): void {
    const { at, plan, windows, limitReached, unreadable, complete } = observation;
    const key = this.accountOf(observation, others) ?? "";
    // Numbers of two unknown accounts must not add up to one.
    if (!key && isOther(this.known.get(key), observation)) this.known.delete(key);
    const known: Known = this.known.get(key) ?? {
      userKey: key ? (observation.session.meta?.userKey ?? null) : null,
      plan: null,
      planAt: "",
      windows: new Map(),
      replacedSeenAt: new Map(),
      completeAt: null,
      limitReached: null,
      formatChanged: false,
      formatAt: "",
    };
    this.known.set(key, known);
    if (plan && at >= known.planAt) Object.assign(known, { plan, planAt: at });
    // Numbers written again may date from before the plan had another limit.
    let current = complete && windows.some(({ repeated }) => !repeated);
    for (const { window, repeated } of windows) {
      const saved = known.windows.get(window.id);
      if (saved && Date.parse(saved.observedAt) >= Date.parse(at)) continue;
      // Codex can write its last numbers again without asking. Another session may know better.
      const newer = saved && (!sameReset(saved.resetsAt, window.resetsAt) || saved.usedPct > window.usedPct);
      if ((repeated && newer) || (saved && isLate(saved, window, observation))) {
        current = false;
        continue;
      }
      const replaced = replacedBy(saved, window);
      if (saved && replaced !== saved.replaced) known.replacedSeenAt.set(window.id, saved.observedAt);
      known.windows.set(window.id, { ...window, replaced });
    }
    if (current && at > (known.completeAt ?? "")) known.completeAt = at;
    // Files are not read in the order they were written: an old session can be found late.
    if (limitReached && at > (known.limitReached?.at ?? "")) known.limitReached = { at, resetsAt: null };
    if ((windows.length > 0 || unreadable) && at >= known.formatAt) {
      Object.assign(known, { formatChanged: unreadable, formatAt: at });
    }
  }

  /**
   * The account the numbers belong to, or null when that is not certain. The file names only the
   * account that created the session, also after another one resumes it. So the numbers have to fit
   * what is known about that account.
   */
  private accountOf(observation: Observation, others: Others): string | null {
    const { session, at, first } = observation;
    if (!session.meta?.account) return null;
    const time = Date.parse(at);
    // Once another account has created a session, an older one may run on either.
    if (others.nextAt <= time) {
      session.movedAt = null;
      return null;
    }
    const known = this.known.get(session.meta.account);
    // A new session is the best evidence there is. It also corrects numbers that were credited wrongly.
    if (first || fits(known, observation)) session.movedAt = null;
    else if (isOther(known, observation)) session.movedAt = at;
    // OpenAI can end a period ahead of time. With several accounts in use, it can as well be another one.
    else if (others.firstAt <= time && differs(known, observation)) session.movedAt = at;
    return session.movedAt ? null : session.meta.account;
  }

  /** When other accounts created sessions in the same home. */
  private othersOf({ home, meta }: Session): Others {
    const others: Others = { firstAt: Infinity, nextAt: Infinity };
    if (!meta?.account) return others;
    for (const { home: otherHome, meta: other } of this.sessions.values()) {
      if (otherHome !== home || !other?.account || other.account === meta.account) continue;
      others.firstAt = Math.min(others.firstAt, other.createdAt);
      if (other.createdAt > meta.createdAt) others.nextAt = Math.min(others.nextAt, other.createdAt);
    }
    return others;
  }
}

/** Whether it is from the period before the known one, which another session has already seen end. */
const isLate = (saved: SavedWindow, window: SavedWindow, { at, first }: Observation) => {
  if (!saved.replaced || !sameReset(window.resetsAt, saved.replaced.resetsAt)) return false;
  const isOver = Date.parse(window.resetsAt) <= Date.parse(at);
  return isOver || (!first && Date.parse(at) - Date.parse(saved.since ?? saved.observedAt) < LATE_BY_MS);
};

/** Each limit in the observation that is news, with what was known about it before. */
const changes = (known: Known | undefined, observation: Observation) =>
  observation.windows.flatMap(({ window, repeated }) => {
    const saved = known?.windows.get(window.id);
    const isNews = saved && !repeated && Date.parse(observation.at) > Date.parse(saved.observedAt) && !isLate(saved, window, observation);
    return isNews ? [{ window, saved }] : [];
  });

/** Whether a limit in use ends when a known one does. Two accounts do not share that minute. */
const fits = (known: Known | undefined, observation: Observation) =>
  changes(known, observation).some(
    ({ window, saved }) =>
      window.usedPct > 0 &&
      ((saved.usedPct > 0 && sameReset(window.resetsAt, saved.resetsAt)) ||
        (saved.replaced !== null && sameReset(window.resetsAt, saved.replaced.resetsAt))),
  );

const isOtherPeriod = (a: SavedWindow, b: SavedWindow) =>
  Math.abs(Date.parse(a.resetsAt) - Date.parse(b.resetsAt)) > LATE_BY_MS;

/** Whether a period had already begun while the account was still seen in another one. */
const isOther = (known: Known | undefined, observation: Observation) =>
  !fits(known, observation) &&
  changes(known, observation).some(({ window, saved }) => {
    if (window.durationSeconds === null || !isOtherPeriod(window, saved)) return false;
    const start = Date.parse(window.resetsAt) - window.durationSeconds * 1000;
    return start < Date.parse(saved.observedAt) - LATE_BY_MS;
  });

/** Whether the plan changed, or a period in use was replaced before its end. */
const differs = (known: Known | undefined, observation: Observation) =>
  Boolean(known?.plan && observation.plan && known.plan !== observation.plan) ||
  changes(known, observation).some(
    ({ window, saved }) =>
      saved.usedPct > 0 && Date.parse(saved.resetsAt) > Date.parse(observation.at) && isOtherPeriod(window, saved),
  );

/** Whether `next` adds nothing to `last` but its later time. */
const repeats = (last: Observation | undefined, next: Observation) =>
  last !== undefined &&
  !last.limitReached &&
  next.windows.length > 0 &&
  next.windows.every(({ repeated }) => repeated) &&
  last.windows.length === next.windows.length &&
  last.windows.every(({ window, repeated }, index) => repeated && window.id === next.windows[index]?.window.id) &&
  last.plan === next.plan &&
  last.complete === next.complete;

function startSession(home: string, line: Buffer, providers: ReadonlyMap<string, boolean> | undefined): Session {
  const session: Session = { home, meta: null, offset: 0, own: true, refused: false, movedAt: null, last: new Map() };
  const parsed = metaSchema.safeParse(parse(line)?.payload);
  if (!parsed.success) return session;
  const { id, timestamp, model_provider: provider, creator_account_id: account, creator_user_id: user } = parsed.data;
  // Another provider can send the same fields about an account of its own, and the name says nothing.
  if (provider && provider !== "openai" && !providers?.get(provider)) return session;
  session.meta = {
    id,
    createdAt: Date.parse(timestamp),
    account: account ? hashAccountKey(`${account}:${user ?? ""}`) : null,
    userKey: user ? hashAccountKey(user) : null,
  };
  session.own = !parsed.data.forked_from_id;
  return session;
}

function parse(line: Buffer): { timestamp?: unknown; type?: unknown; payload?: Record<string, unknown> } | null {
  try {
    const value = JSON.parse(line.toString("utf8"));
    return value && typeof value === "object" && value.payload && typeof value.payload === "object" ? value : null;
  } catch {
    return null;
  }
}

const USED_LINES = ['"token_count"', '"thread_settings_applied"', '"usage_limit_exceeded"'];

function readLine(line: Buffer, session: Session): Observation | null {
  if (!USED_LINES.some((name) => line.includes(name))) return null;
  const message = parse(line);
  // Chat content can quote these names, so only the line's own type counts.
  if (message?.type !== "event_msg" || !message.payload) return null;
  const { payload } = message;
  if (payload.type === "thread_settings_applied" && payload.thread_id === session.meta?.id) session.own = true;
  const at = z.iso.datetime().safeParse(message.timestamp);
  if (!session.own || !at.success) return null;
  const base = { session, at: at.data, plan: null, windows: [], first: false, limitReached: false, unreadable: false, complete: false };
  if (payload.type === "task_complete") {
    const error = payload.error as { codex_error_info?: unknown } | null | undefined;
    if (error?.codex_error_info !== "usage_limit_exceeded") return null;
    session.refused = true;
    return { ...base, limitReached: true };
  }
  if (payload.type !== "token_count" || !payload.rate_limits) return null;
  return readLimits(payload.rate_limits, base);
}

function readLimits(value: unknown, base: Observation): Observation | null {
  const limits = limitsSchema.safeParse(value);
  if (!limits.success) return { ...base, unreadable: true };
  const { limit_id: limit, plan_type: plan, primary, secondary } = limits.data;
  const slots = [primary, secondary].filter((slot) => slot != null);
  // Null means "not reported", as in a refused request. It never clears a number.
  if (slots.length === 0) return null;
  const { last, refused, meta } = base.session;
  const isNew = Date.parse(base.at) - (meta?.createdAt ?? 0) < NEW_MS;
  const first = last.size === 0 && !refused && isNew;
  const windows = slots.flatMap((slot) => {
    const parsed = slotSchema.safeParse(slot);
    if (!parsed.success) return [];
    const { used_percent: usedPct, window_minutes: minutes, resets_at: seconds } = parsed.data;
    const reset = new Date(seconds * 1000).toISOString();
    const read = {
      ...chatgptWindow(limit ?? "codex", minutes),
      usedPct,
      resetsAt: reset,
      observedAt: base.at,
      replaced: null,
    };
    const last = base.session.last.get(read.id);
    const repeated = last !== undefined && last.usedPct === usedPct && sameReset(last.resetsAt, reset);
    const window: SavedWindow = { ...read, since: repeated ? (last.since ?? last.observedAt) : base.at };
    base.session.last.set(window.id, window);
    return [{ window, repeated }];
  });
  // Codex reports a plan's own limits together. A limit on one model comes separately.
  const complete = (limit ?? "codex") === "codex" && windows.length === slots.length;
  return { ...base, plan: plan ?? null, windows, first: first && windows.length > 0, unreadable: windows.length === 0, complete };
}

/** Windows can list an old size for a file that is still open, so there the file itself is asked. */
async function sizeOf(file: string): Promise<number> {
  if (process.platform !== "win32") return (await stat(file)).size;
  const handle = await open(file, "r");
  try {
    return (await handle.stat()).size;
  } finally {
    await handle.close();
  }
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isSession = (name: string) => /(?:^|[\\/])rollout-[^\\/]+\.jsonl$/.test(name);
/** The archive comes last, so that a file that moves there during a scan is not missed. */
const sessionsDirs = (home: string) => [path.join(home, "sessions"), path.join(home, "archived_sessions")];
/** A session file keeps its name wherever it is. */
const idOf = ({ file, home }: SessionFile) => path.join(home, path.basename(file));

/** Codex sorts its sessions into year, month and day, and puts archived ones into one folder. */
const MAX_DEPTH = 4;

/** One folder at a time, so that one which cannot be read does not hide the others. */
async function sessionFiles(directory: string, depth = 0): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(
    entries.map((entry) => {
      const file = path.join(directory, entry.name);
      if (isSession(entry.name)) return [file];
      return depth < MAX_DEPTH && (entry.isDirectory() || entry.isSymbolicLink()) ? sessionFiles(file, depth + 1) : [];
    }),
  );
  return found.flat();
}

async function recentFiles(home: string, now: number) {
  const names: string[] = [];
  for (const directory of sessionsDirs(home)) names.push(...(await sessionFiles(directory)));
  const files = await Promise.all(
    names.map(async (file) => {
      const info = await stat(file).catch(() => null);
      return info && now - info.mtimeMs < LOOK_BACK_MS ? [{ file, home, modifiedAt: info.mtimeMs }] : [];
    }),
  );
  return files.flat();
}

async function firstLine(file: string, size: number): Promise<Buffer | null> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, MAX_LINE_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    return end === -1 ? null : buffer.subarray(0, end);
  } finally {
    await handle.close();
  }
}

/** Calls back for each complete line and returns where the next one starts. */
async function readLines(file: string, from: number, to: number, onLine: (line: Buffer) => void): Promise<number> {
  const handle = await open(file, "r");
  try {
    let next = from;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    for (let position = from; position < to; ) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, to - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        const part = data.subarray(start, end);
        if (pendingBytes + part.length <= MAX_LINE_BYTES) onLine(pendingBytes ? Buffer.concat([...pending, part]) : part);
        pending = [];
        pendingBytes = 0;
        start = end + 1;
        next = position + start;
      }
      const rest = data.subarray(start);
      pendingBytes += rest.length;
      if (pendingBytes <= MAX_LINE_BYTES) pending.push(rest);
      else pending = [];
      position += bytesRead;
    }
    return next;
  } finally {
    await handle.close();
  }
}

/**
 * Keeps `quota` current while Codex writes. Returns the cleanup. File sizes are checked on a timer
 * because Codex keeps a session file open, and macOS reports a change only when a file is closed.
 */
export function watchCodex(quota: CodexQuota, homes: readonly string[]): () => void {
  let foundAt = -Infinity;
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      const find = performance.now() - foundAt >= FIND_MS;
      if (find) foundAt = performance.now();
      await (find ? quota.scan(homes) : quota.update());
    } catch (error) {
      console.error("Could not read Codex sessions", (error as Error).name);
    } finally {
      busy = false;
    }
  };
  void check();
  const timer = setInterval(check, CHECK_MS);
  return () => clearInterval(timer);
}
