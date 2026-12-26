// Loaded into Pi with `--extension`. ChatGPT sends the plan's quota along with each reply, and this
// saves the numbers beside itself. It changes nothing in the session, and must never delay or stop
// it: Pi waits for each handler, and exits if an extension fails to load. This file must stay
// self-contained: the plugin writes it to disk on its own.
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDERS = ["openai-codex", "openai"];

export default function observeQuota(pi) {
  try {
    const dataDir = dirname(fileURLToPath(import.meta.url));
    let queue = Promise.resolve();
    // Not returned, so Pi does not wait for the disk.
    const save = (update) => {
      queue = queue.then(() => store(dataDir, update)).catch(() => {});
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

function toWindows(limit, slots) {
  const observedAt = new Date().toISOString();
  const windows = {};
  for (const slot of slots) {
    const { used_percent: used, window_minutes: minutes, reset_at: reset } = slot ?? {};
    if (![used, minutes, reset].every(Number.isFinite) || used < 0 || minutes <= 0) continue;
    if (reset * 1000 <= Date.now()) continue;
    windows[`${limit}:${minutes}`] = { usedPct: used, resetsAt: iso(reset), observedAt };
  }
  return windows;
}

function fromEvent({ plan_type: plan, metered_limit_name, limit_name, rate_limits: limits }) {
  const limit = String(metered_limit_name ?? limit_name ?? "codex").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 60);
  const slots = [limits?.primary, limits?.secondary];
  const windows = toWindows(limit, slots);
  const reached = limits?.limit_reached === true;
  // An account can have no limits at all. Only a limit in another shape means the format changed.
  const unreadable = slots.some(Boolean) && Object.keys(windows).length === 0;
  return { plan, windows, unreadable, limitReached: reached ? { at: new Date().toISOString(), resetsAt: null } : null };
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
  const resetsAt = Number.isFinite(error.resets_at) ? iso(error.resets_at) : null;
  return { plan: error.plan_type, windows: {}, unreadable: false, limitReached: { at: new Date().toISOString(), resetsAt } };
}

/** Remembers the period before this one. The same rule as `replacedBy` in shared/quota.ts. */
function follow(saved, next) {
  if (!saved) return next;
  const same = Math.abs(Date.parse(saved.resetsAt) - Date.parse(next.resetsAt)) <= 60_000;
  const replaced =
    saved.usedPct === 0 || same ? saved.replaced : { usedPct: saved.usedPct, resetsAt: saved.resetsAt };
  return replaced ? { ...next, replaced } : next;
}

async function store(dataDir, { plan, windows, unreadable, limitReached }) {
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
    windows: {
      ...known?.windows,
      ...Object.fromEntries(Object.entries(windows).map(([id, next]) => [id, follow(known?.windows?.[id], next)])),
    },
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
