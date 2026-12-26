import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { replacedBy, sameReset, type Reading, type SavedWindow } from "../shared/quota.ts";
import { chatgptPlan, chatgptWindow } from "./store.ts";

/** A weekly limit cannot be open in a file untouched for longer. */
const LOOK_BACK_MS = 7 * 86_400_000;
const MAX_FILES = 500;
const CHUNK_BYTES = 1024 * 1024;
/** Longer lines hold images or pasted files, never quota. */
const MAX_LINE_BYTES = 1024 * 1024;
/** A long reply can report numbers from when it started, after another session saw newer ones. */
const LATE_BY_MS = 30 * 60_000;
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
  meta: { id: string; createdAt: number; account: string | null } | null;
  offset: number;
  /** False in a fork until its own part starts. What comes before was copied from the parent. */
  own: boolean;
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
  /** The session's first numbers. They come right after the account in the file created it. */
  first: boolean;
  limitReached: boolean;
  unreadable: boolean;
  /** Lists every limit of the plan, so one that is missing is gone. */
  complete: boolean;
}

interface Known {
  plan: string | null;
  planAt: string;
  windows: Map<string, SavedWindow>;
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
  private readonly sessions = new Map<string, Session>();
  private readonly known = new Map<string, Known>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();
  private ignoreBefore = 0;
  private recent: readonly SessionFile[] = [];

  /** Reads the sessions of the last week, or what was added to them since. */
  async scan(homes: readonly string[], now = Date.now()): Promise<void> {
    await this.enqueue(async () => {
      const found = (await Promise.all(homes.map((home) => recentFiles(home, now)))).flat();
      this.recent = found.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, MAX_FILES);
      await this.read(this.recent);
    });
  }

  /** Reads what was added to the files the last scan found. */
  async update(): Promise<void> {
    await this.enqueue(() => this.read(this.recent));
  }

  /** Forgets everything up to `at`, and does not read it again. */
  async ignore(at: number): Promise<void> {
    await this.enqueue(async () => {
      this.ignoreBefore = Math.max(this.ignoreBefore, at);
      this.known.clear();
      this.notify();
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  readings(): Reading[] {
    return [...this.known].map(([key, { plan, windows, completeAt, limitReached, formatChanged }]) => ({
      subscription: "chatgpt",
      harness: "codex",
      key: key || null,
      label: "",
      plan: chatgptPlan(plan),
      windows: [...windows.values()],
      completeAt,
      limitReached,
      formatChanged,
      signedIn: false,
    }));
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
    for (const { file, home } of files) {
      try {
        observations.push(...(await this.readFile(file, home)));
      } catch (error) {
        // Codex may have moved the file to its archive. A path would name the user, so leave it out.
        if (!isMissing(error)) console.error("Could not read a Codex session file", (error as Error).name);
      }
    }
    observations.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let changed = false;
    for (const observation of observations) changed = this.apply(observation) || changed;
    if (changed) this.notify();
  }

  private async readFile(file: string, home: string): Promise<Observation[]> {
    const { size } = await stat(file);
    let session = this.sessions.get(file);
    if (session && size === session.offset) return [];
    // A shorter file was replaced, so nothing known about it holds.
    if (!session || size < session.offset) {
      const first = await firstLine(file, size);
      if (!first) return [];
      session = startSession(home, first);
      this.sessions.set(file, session);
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
      if (observation) observations.push(observation);
    });
    return observations;
  }

  private apply(observation: Observation): boolean {
    const { at, plan, windows, limitReached, unreadable, complete } = observation;
    if (Date.parse(at) <= this.ignoreBefore) return false;
    const key = this.accountOf(observation) ?? "";
    // Numbers of two unknown accounts must not add up to one.
    if (!key && isOther(this.known.get(key), observation)) this.known.delete(key);
    const known: Known = this.known.get(key) ?? {
      plan: null,
      planAt: "",
      windows: new Map(),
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
      if (repeated && newer) {
        current = false;
        continue;
      }
      known.windows.set(window.id, { ...window, replaced: replacedBy(saved, window) });
    }
    if (current && at > (known.completeAt ?? "")) known.completeAt = at;
    // Files are not read in the order they were written: an old session can be found late.
    if (limitReached && at > (known.limitReached?.at ?? "")) known.limitReached = { at, resetsAt: null };
    if ((windows.length > 0 || unreadable) && at >= known.formatAt) {
      Object.assign(known, { formatChanged: unreadable, formatAt: at });
    }
    return true;
  }

  /**
   * The account the numbers belong to, or null when that is not certain. The file names only the
   * account that created the session, also after another one resumes it. So the numbers have to fit
   * what is known about that account.
   */
  private accountOf(observation: Observation): string | null {
    const { session, at, first } = observation;
    const { home, meta } = session;
    if (!meta?.account) return null;
    const known = this.known.get(meta.account);
    const others = [...this.sessions.values()].flatMap(({ home: at, meta: other }) =>
      at === home && other?.account && other.account !== meta.account ? [other.createdAt] : [],
    );
    const time = Date.parse(at);
    if (first || fits(known, observation)) session.movedAt = null;
    // A period that ends ahead of time can be a gift from OpenAI. With several accounts in use it
    // can as well be one of the others.
    else if (isOther(known, observation) || (others.some((createdAt) => createdAt <= time) && differs(known, observation))) {
      session.movedAt = at;
    }
    // Once another account has created a session, an older one may run on either.
    const shared = others.some((createdAt) => createdAt > meta.createdAt && createdAt <= time);
    return shared || session.movedAt ? null : meta.account;
  }
}

/** Each limit in the observation that is news, with what was known about it before. */
const changes = (known: Known | undefined, { at, windows }: Observation) =>
  windows.flatMap(({ window, repeated }) => {
    const saved = known?.windows.get(window.id);
    return saved && !repeated && Date.parse(at) > Date.parse(saved.observedAt) ? [{ window, saved }] : [];
  });

/** Whether a limit in use ends when the known one does. Two accounts do not share that minute. */
const fits = (known: Known | undefined, observation: Observation) =>
  changes(known, observation).some(
    ({ window, saved }) => window.usedPct > 0 && saved.usedPct > 0 && sameReset(window.resetsAt, saved.resetsAt),
  );

/** Whether a period had already begun while the account was still seen in another one. */
const isOther = (known: Known | undefined, observation: Observation) =>
  !fits(known, observation) &&
  changes(known, observation).some(({ window, saved }) => {
    if (window.durationSeconds === null || sameReset(window.resetsAt, saved.resetsAt)) return false;
    const start = Date.parse(window.resetsAt) - window.durationSeconds * 1000;
    return start < Date.parse(saved.observedAt) - LATE_BY_MS;
  });

/** Whether the plan changed, or a period in use was replaced before its end. */
const differs = (known: Known | undefined, observation: Observation) =>
  Boolean(known?.plan && observation.plan && known.plan !== observation.plan) ||
  changes(known, observation).some(
    ({ window, saved }) =>
      saved.usedPct > 0 && Date.parse(saved.resetsAt) > Date.parse(observation.at) && !sameReset(window.resetsAt, saved.resetsAt),
  );

function startSession(home: string, line: Buffer): Session {
  const session: Session = { home, meta: null, offset: 0, own: true, movedAt: null, last: new Map() };
  const parsed = metaSchema.safeParse(parse(line)?.payload);
  if (!parsed.success) return session;
  const { id, timestamp, model_provider: provider, creator_account_id: account, creator_user_id: user } = parsed.data;
  // Another provider can send the same fields about an account of its own.
  if (provider && provider !== "openai") return session;
  session.meta = {
    id,
    createdAt: Date.parse(timestamp),
    account: account ? hashAccountKey(`${account}:${user ?? ""}`) : null,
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
    return error?.codex_error_info === "usage_limit_exceeded" ? { ...base, limitReached: true } : null;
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
  const first = base.session.last.size === 0;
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

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isSession = (name: string) => /(?:^|[\\/])rollout-[^\\/]+\.jsonl$/.test(name);
const sessionsDir = (home: string) => path.join(home, "sessions");

/** Codex sorts its sessions into year, month and day. */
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
  const names = await sessionFiles(sessionsDir(home));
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
