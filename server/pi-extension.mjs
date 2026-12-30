// Loaded into Pi with `--extension`. ChatGPT sends the plan's quota along with each reply, and this
// saves the numbers beside itself. It changes nothing in the session, and must never delay or stop
// it: Pi waits for each handler, and exits if an extension fails to load. This file must stay
// self-contained: the plugin writes it to disk on its own.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PROVIDERS = ["openai-codex", "openai"];
/** Saving takes milliseconds, so an older lock is from a Pi that was killed. */
const LOCK_STALE_MS = 1000;
const LOCK_WAIT_MS = 2000;
const IN_USE = ["EPERM", "EACCES", "EBUSY"];

/** How long numbers wait for the user of the same reply. The two arrive together. */
const HOLD_MS = 5000;

export default function observeQuota(pi) {
  try {
    const dataDir = dirname(fileURLToPath(import.meta.url));
    let queue = Promise.resolve();
    // Not returned, so Pi does not wait for the disk.
    const save = (update, userKey) => {
      queue = queue.then(() => locked(dataDir, () => store(dataDir, update, userKey))).catch(() => {});
    };
    let held = [];
    let heldAt;
    let timer;
    const release = (userKey) => {
      clearTimeout(timer);
      if (held.length > 0) save(joined(held, heldAt), userKey);
      held = [];
    };
    const hold = (update) => {
      held.push(update);
      heldAt = new Date().toISOString();
      clearTimeout(timer);
      timer = setTimeout(release, HOLD_MS, null);
      timer.unref?.();
    };
    pi.on("provider_stream_event", ({ data, provider }) => {
      try {
        if (!PROVIDERS.includes(provider)) return;
        if (data?.type === "codex.rate_limits") return hold(fromEvent(data));
        if (data?.type === "error") {
          const refusal = fromError(data);
          if (refusal) hold(refusal);
          return release(null);
        }
        if (held.length === 0 || !data?.response) return;
        // The person, not the login: OpenAI puts it in each reply. The response also repeats private
        // text, so nothing else is read. It is never kept for the next reply, as the login can change.
        const { safety_identifier: user } = data.response;
        if (typeof user === "string" && user) release(createHash("sha256").update(user).digest("hex"));
        else if (data.type === "response.completed") release(null);
      } catch {
        // Never let collection affect the session.
      }
    });
    // Pi falls back to plain HTTP where WebSocket is blocked. The numbers are in the headers then.
    pi.on("after_provider_response", ({ headers }, context) => {
      try {
        if (!PROVIDERS.includes(context?.model?.provider)) return;
        // Those of a reply that failed. This one can be on another login.
        release(null);
        for (const update of fromHeaders(headers ?? {})) hold(update);
      } catch {
        // Never let collection affect the session.
      }
    });
    pi.on("session_shutdown", () => release(null));
    // A reply that was stopped can have left numbers. The request is not read, and nothing is
    // returned, because that would replace it.
    pi.on("before_provider_request", () => release(null));
  } catch {
    // A Pi without these events runs as usual.
  }
}

const iso = (seconds) => new Date(seconds * 1000).toISOString();

/**
 * One reply can bring each limit apart. They get one time, which tells the plugin that they are of
 * one account. It also has to be the one of the whole list: a later one would say that these are gone.
 */
function joined(updates, at) {
  const windows = Object.entries(Object.assign({}, ...updates.map((update) => update.windows)));
  const refusal = updates.findLast((update) => update.refusal)?.refusal;
  return {
    plan: updates.findLast(({ plan }) => plan)?.plan,
    windows: Object.fromEntries(windows.map(([id, window]) => [id, { ...window, observedAt: at }])),
    completeAt: updates.some(({ isComplete }) => isComplete) ? at : null,
    unreadable: updates.every(({ unreadable }) => unreadable),
    limitReached: refusal ? { at, ...refusal } : null,
  };
}

function toWindows(limit, slots) {
  const windows = {};
  for (const slot of slots) {
    const { used_percent: used, window_minutes: minutes, reset_at: reset } = slot ?? {};
    if (![used, minutes, reset].every(Number.isFinite) || used < 0 || minutes <= 0) continue;
    // Seconds. A larger number is another unit, and makes a date the plugin cannot read back.
    if (reset * 1000 <= Date.now() || reset > 1e11) continue;
    windows[`${limit}:${minutes}`] = { usedPct: used, resetsAt: iso(reset) };
  }
  return windows;
}

const limitId = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 60);

function fromEvent({ plan_type: plan, metered_limit_name, limit_name, rate_limits: limits }) {
  const update = fromSlots(limitId(metered_limit_name ?? limit_name ?? "codex"), [limits?.primary, limits?.secondary]);
  return { ...update, plan, refusal: limits?.limit_reached === true ? { resetsAt: null } : null };
}

function fromSlots(limit, slots) {
  const windows = toWindows(limit, slots);
  const count = Object.keys(windows).length;
  // A plan's own limits come together, so one that is missing is gone.
  const isComplete = limit === "codex" && count > 0 && count === slots.filter(Boolean).length;
  // An account can have no limits at all. Only a limit in another shape means the format changed.
  return { windows, isComplete, unreadable: slots.some(Boolean) && count === 0 };
}

/** One update for each limit: "x-codex-…" for the plan, "x-codex-mini-…" for one model. */
function fromHeaders(headers) {
  const names = Object.keys(headers).flatMap((name) => /^x-(codex.*)-primary-used-percent$/i.exec(name)?.[1] ?? []);
  const values = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return names.map((name) => {
    const slot = (which) => {
      const read = (field) => {
        const value = values[`x-${name.toLowerCase()}-${which}-${field}`];
        return value ? Number(value) : NaN;
      };
      return { used_percent: read("used-percent"), window_minutes: read("window-minutes"), reset_at: read("reset-at") };
    };
    const slots = [slot("primary"), slot("secondary")];
    // An absent second limit has no headers, so it does not show that the list is complete.
    return { ...fromSlots(limitId(name), slots), isComplete: false, plan: values["x-codex-plan-type"] };
  });
}

function fromError(data) {
  const error = data.error ?? data;
  if ((error.type ?? error.code) !== "usage_limit_reached" && error.code !== "usage_limit_reached") return null;
  const resetsAt = error.resets_at > 0 && error.resets_at <= 1e11 ? iso(error.resets_at) : null;
  return { plan: error.plan_type, windows: {}, unreadable: false, refusal: { resetsAt } };
}

/** One Pi at a time, or two that save at once would lose what one of them read. */
async function locked(dataDir, work) {
  const lock = join(dataDir, "pi.lock");
  const giveUpAt = Date.now() + LOCK_WAIT_MS;
  let held = false;
  try {
    while (!(held = await take(lock)) && Date.now() < giveUpAt) {
      if (await isStale(lock)) await removeStale(lock);
      else await sleep(5 + Math.random() * 20);
    }
  } catch {
    // Without the lock it still saves: a lost number is rare, and better than none.
  }
  try {
    await work();
  } finally {
    if (held) await rm(lock, { force: true });
  }
}

async function take(lock) {
  try {
    await (await open(lock, "wx", 0o600)).close();
    return true;
  } catch (error) {
    if (error.code === "EEXIST" || (process.platform === "win32" && IN_USE.includes(error.code))) return false;
    throw error;
  }
}

async function isStale(lock) {
  const info = await stat(lock).catch(() => null);
  // The clock can have been set back since, so an age below zero counts too.
  return info !== null && Math.abs(Date.now() - info.mtimeMs) > LOCK_STALE_MS;
}

/** One Pi at a time here too, or the second would remove the new lock of the first. */
async function removeStale(lock) {
  const guard = `${lock}.stale`;
  if (!(await take(guard))) {
    if (await isStale(guard)) await rm(guard, { force: true });
    else await sleep(5 + Math.random() * 20);
    return;
  }
  try {
    if (await isStale(lock)) await rm(lock, { force: true });
  } finally {
    await rm(guard, { force: true });
  }
}

async function readSaved(file) {
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    return saved?.version === 1 ? saved : null;
  } catch {
    // Missing or damaged: start again from this event.
    return null;
  }
}

/** A refusal names no user, but it ends when one of that user's limits does. */
async function refusedFile(directory, { plan, limitReached }) {
  const found = [];
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^chatgpt\.pi\.[0-9a-f]{64}\.json$/.test(name)) continue;
    const saved = await readSaved(join(directory, name));
    const limits = saved && (!plan || saved.plan === plan) ? Object.values(saved.windows ?? {}) : [];
    if (limits.some(({ resetsAt }) => isSameReset(resetsAt, limitReached.resetsAt))) found.push(name);
  }
  return found.length === 1 ? found[0] : null;
}

const isSameReset = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 60_000;
/** A long reply can report numbers from when it started. */
const LATE_BY_MS = 30 * 60_000;

/**
 * Whether a reply can be of the account that `saved` is of. A file can get replies of several, and
 * their limits must not add up to one account. A limit in use ends at a minute of its own. One that
 * ends at another time is of another account, unless the old period was over when this one began.
 */
function canBeSame(saved, windows) {
  const limits = Object.keys(windows);
  const both = limits.filter((id) => saved[id]).map((id) => ({ before: saved[id], after: windows[id], minutes: Number(id.split(":")[1]) }));
  if (both.some(({ before, after }) => before.usedPct > 0 && after.usedPct > 0 && isSameReset(before.resetsAt, after.resetsAt))) return true;
  // The limits of the whole plan come together, so two replies about it have one in common.
  const isOnPlan = (id) => id.startsWith("codex:");
  if (limits.some(isOnPlan) && Object.keys(saved).some(isOnPlan) && !limits.some((id) => isOnPlan(id) && saved[id])) return false;
  return !both.some(({ before, after, minutes }) => {
    if (isSameReset(before.resetsAt, after.resetsAt)) return false;
    const isOpen = before.usedPct > 0 && Date.parse(before.resetsAt) > Date.now();
    return isOpen || Date.parse(after.resetsAt) - minutes * 60_000 < Date.parse(before.observedAt) - LATE_BY_MS;
  });
}

async function store(dataDir, update, userKey) {
  if (existsSync(join(dataDir, "off-pi"))) return;
  const { plan, windows, completeAt, unreadable, limitReached } = update;
  const directory = join(dataDir, "accounts");
  // One that comes with numbers has those to go by.
  const isAlone = !userKey && limitReached?.resetsAt && Object.keys(windows).length === 0;
  const refused = isAlone ? await refusedFile(directory, update) : null;
  const file = join(directory, refused ?? `chatgpt.pi.${userKey ?? "unknown"}.json`);
  const previous = await readSaved(file);
  // Another plan means another account, or new limits. Either way the old numbers say nothing.
  const isOther = previous && ((plan && previous.plan && plan !== previous.plan) || !canBeSame(previous.windows ?? {}, windows));
  const known = isOther ? null : previous;
  const next = {
    version: 1,
    label: "",
    plan: plan ?? known?.plan ?? null,
    windows: { ...known?.windows, ...windows },
    completeAt: completeAt ?? known?.completeAt ?? null,
    limitReached: limitReached ?? known?.limitReached ?? null,
    unrecognizedAt: unreadable ? new Date().toISOString() : null,
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
    await replace(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Windows refuses to replace a file that another program has open, such as a virus scanner. */
async function replace(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (process.platform !== "win32" || attempt === 5 || !IN_USE.includes(error.code)) throw error;
      await sleep(10 * 2 ** attempt);
    }
  }
}
