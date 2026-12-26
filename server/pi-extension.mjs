// Loaded into Pi with `--extension`. ChatGPT sends the plan's quota along with each reply, and this
// saves the numbers beside itself. It changes nothing in the session, and must never delay or stop
// it: Pi waits for each handler, and exits if an extension fails to load. This file must stay
// self-contained: the plugin writes it to disk on its own.
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PROVIDERS = ["openai-codex", "openai"];
/** Saving takes milliseconds, so an older lock is from a Pi that was killed. */
const LOCK_STALE_MS = 1000;
const LOCK_WAIT_MS = 2000;

export default function observeQuota(pi) {
  try {
    const dataDir = dirname(fileURLToPath(import.meta.url));
    let queue = Promise.resolve();
    // Not returned, so Pi does not wait for the disk.
    const save = (update) => {
      queue = queue.then(() => locked(dataDir, () => store(dataDir, update))).catch(() => {});
    };
    pi.on("provider_stream_event", ({ data, provider }) => {
      try {
        if (data?.type !== "codex.rate_limits" && data?.type !== "error") return;
        if (!PROVIDERS.includes(provider)) return;
        const update = data.type === "error" ? fromError(data) : fromEvent(data);
        if (update) save(update);
      } catch {
        // Never let collection affect the session.
      }
    });
    // Pi falls back to plain HTTP where WebSocket is blocked. The numbers are in the headers then.
    pi.on("after_provider_response", ({ headers }, context) => {
      try {
        if (!headers?.["x-codex-primary-used-percent"] || !PROVIDERS.includes(context?.model?.provider)) return;
        save(fromHeaders(headers));
      } catch {
        // Never let collection affect the session.
      }
    });
  } catch {
    // A Pi without these events runs as usual.
  }
}

const iso = (seconds) => new Date(seconds * 1000).toISOString();

function toWindows(limit, slots, observedAt = new Date().toISOString()) {
  const windows = {};
  for (const slot of slots) {
    const { used_percent: used, window_minutes: minutes, reset_at: reset } = slot ?? {};
    if (![used, minutes, reset].every(Number.isFinite) || used < 0 || minutes <= 0) continue;
    // Seconds. A larger number is another unit, and makes a date the plugin cannot read back.
    if (reset * 1000 <= Date.now() || reset > 1e11) continue;
    windows[`${limit}:${minutes}`] = { usedPct: used, resetsAt: iso(reset), observedAt };
  }
  return windows;
}

function fromEvent({ plan_type: plan, metered_limit_name, limit_name, rate_limits: limits }) {
  const limit = String(metered_limit_name ?? limit_name ?? "codex").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 60);
  const slots = [limits?.primary, limits?.secondary];
  const now = new Date().toISOString();
  const windows = toWindows(limit, slots, now);
  // A plan's own limits come together, so one that is missing is gone. The time is the one in the
  // windows: a later one would say that these are gone too.
  const count = Object.keys(windows).length;
  const completeAt = limit === "codex" && count > 0 && count === slots.filter(Boolean).length ? now : null;
  const reached = limits?.limit_reached === true;
  // An account can have no limits at all. Only a limit in another shape means the format changed.
  const unreadable = slots.some(Boolean) && count === 0;
  return { plan, windows, completeAt, unreadable, limitReached: reached ? { at: now, resetsAt: null } : null };
}

function fromHeaders(headers) {
  const slot = (name) => {
    const read = (field) => {
      const value = headers[`x-codex-${name}-${field}`];
      return value ? Number(value) : NaN;
    };
    return { used_percent: read("used-percent"), window_minutes: read("window-minutes"), reset_at: read("reset-at") };
  };
  const windows = toWindows("codex", [slot("primary"), slot("secondary")]);
  return { windows, unreadable: Object.keys(windows).length === 0, limitReached: null };
}

function fromError(data) {
  const error = data.error ?? data;
  if ((error.type ?? error.code) !== "usage_limit_reached" && error.code !== "usage_limit_reached") return null;
  const resetsAt = error.resets_at > 0 && error.resets_at <= 1e11 ? iso(error.resets_at) : null;
  return { plan: error.plan_type, windows: {}, unreadable: false, limitReached: { at: new Date().toISOString(), resetsAt } };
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
    if (error.code === "EEXIST") return false;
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

async function store(dataDir, { plan, windows, completeAt, unreadable, limitReached }) {
  if (existsSync(join(dataDir, "off-pi"))) return;
  const directory = join(dataDir, "accounts");
  const file = join(directory, "chatgpt.pi.unknown.json");
  let previous;
  try {
    previous = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // Missing or damaged: start again from this event.
  }
  // Another plan means another account, or new limits. Either way the old numbers say nothing.
  const known = previous?.version === 1 && !(plan && previous.plan && plan !== previous.plan) ? previous : null;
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
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
