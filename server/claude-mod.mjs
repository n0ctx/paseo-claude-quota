// A mod that Claude Code loads itself, so quota is collected in sessions that nothing wraps, such as
// those in a terminal. It saves what Claude Code already knows about the limits, beside the relay's
// numbers, and changes nothing in the session. This file must stay self-contained: the plugin writes
// it to disk on its own. A mod has no Node: files and variables are reached through `$` alone, and
// `claude plugin validate` accepts `$` only in calls to functions declared at the top of the file.

const DATA_DIR = "__DATA_DIR__";
/** The limits a mod is told about. Claude Code knows of others that it does not pass on. */
const KINDS = ["five_hour", "seven_day"];

export function register(on) {
  /** `account` is the login this load started with; while it is null nothing is saved. */
  const state = { loaded: false, account: null, held: false, queue: Promise.resolve() };

  on("session.start", async ($, e, next) => {
    await begin($, state);
    return next(e);
  });
  // Also raised when only the cost or the context moved. Saving then would pass old numbers as new.
  on("session.measure", async ($, e, next) => {
    const result = await next(e);
    if (e.changed?.includes("rateLimits")) await record($, state, false);
    return result;
  });
  // A reply confirms the numbers even when they did not move. A failed turn confirms nothing.
  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId && e.reason === "answer" && e.usage?.output_tokens > 0) await record($, state, true);
    return result;
  });
}

async function begin($, state) {
  if (state.loaded) return;
  state.loaded = true;
  try {
    // Numbers that exist before any reply mean the mod was reloaded in mid-session. The login may
    // have changed since they arrived, so they wait for the next reply.
    state.held = (await $.session.usage()).rateLimits.length > 0;
    state.account = (await readAccount($))?.key ?? null;
  } catch {
    // Never let collection affect the session.
  }
}

/** One at a time: two events of one reply would otherwise write over each other. */
function record($, state, replied) {
  state.queue = state.queue.then(() => save($, state, replied)).catch(() => {});
  return state.queue;
}

async function save($, state, replied) {
  if (!state.account) return;
  if (replied) state.held = false;
  const account = await readAccount($);
  if (!account) return;
  // A running session adopts a new login, and keeps the old one's numbers until its next reply. So
  // one change ends collection here for good, even if the first login comes back.
  if (account.key !== state.account) {
    state.account = null;
    return;
  }
  if (state.held || (await usesOtherCredentials($))) return;
  // No folder means the plugin is gone, and a write would bring it back.
  if (!(await $.fs.exists(`${DATA_DIR}/accounts`))) return;
  if (await $.fs.exists(`${DATA_DIR}/off-claude-code`)) return;

  const now = new Date();
  const { windows, unreadable } = readWindows((await $.session.usage()).rateLimits, now);
  if (!unreadable && Object.keys(windows).length === 0) return;
  // Its own file: the relay knows more limits, and the two must not write over each other.
  const file = `${DATA_DIR}/accounts/${account.key}.terminal.json`;
  const previous = await readSaved($, file);
  const next = {
    version: 1,
    label: account.email,
    plan: null,
    windows: {
      ...previous.windows,
      ...Object.fromEntries(Object.entries(windows).map(([name, next]) => [name, follow(previous.windows[name], next)])),
    },
    // Never set: some limits are not listed here, so a missing one is not gone.
    completeAt: null,
    limitReached: null,
    unrecognizedAt: unreadable ? now.toISOString() : null,
  };
  const temporary = `${file}.${Date.now()}${Math.floor(Math.random() * 1e6)}.tmp`;
  try {
    await $.fs.write(temporary, JSON.stringify(next));
    await $.fs.rename(temporary, file);
  } catch (error) {
    await $.fs.remove(temporary).catch(() => {});
    throw error;
  }
}

/** `unreadable` is true only if there were limits and none could be read, so the format changed. */
function readWindows(limits, now) {
  const windows = {};
  let broken = false;
  for (const { kind, percentUsed, resetsAt } of limits) {
    if (!KINDS.includes(kind)) continue;
    const reset = resetsAt === undefined ? null : Date.parse(resetsAt);
    if (!Number.isFinite(percentUsed) || percentUsed < 0 || Number.isNaN(reset)) {
      broken = true;
    } else if (reset > now.getTime()) {
      windows[kind] = {
        usedPct: Math.round(percentUsed * 10) / 10,
        resetsAt: new Date(reset).toISOString(),
        observedAt: now.toISOString(),
      };
    }
  }
  return { windows, unreadable: broken && Object.keys(windows).length === 0 };
}

/** Remembers the period before this one. The same rule as `replacedBy` in shared/quota.ts. */
function follow(saved, next) {
  if (!saved) return next;
  const same = Math.abs(Date.parse(saved.resetsAt) - Date.parse(next.resetsAt)) <= 60_000;
  const replaced =
    saved.usedPct === 0 || same ? saved.replaced : { usedPct: saved.usedPct, resetsAt: saved.resetsAt };
  return replaced ? { ...next, replaced } : next;
}

async function readSaved($, file) {
  try {
    const saved = JSON.parse(await $.fs.read(file));
    if (saved?.version === 1 && saved.windows && typeof saved.windows === "object") return saved;
  } catch {
    // Missing or damaged: start again from these numbers.
  }
  return { windows: {} };
}

/**
 * Reads `oauthAccount` only. The file can hold other secrets, so nothing else leaves this function,
 * not even a parse error, which would quote it.
 */
async function readAccount($) {
  try {
    const directory =
      (await $.env.get("CLAUDE_CONFIG_DIR"))?.trim() ||
      // Claude Code goes by USERPROFILE on Windows, whatever HOME says. WSL can have both.
      ((await $.env.get("OS")) === "Windows_NT" && (await $.env.get("USERPROFILE"))) ||
      (await $.env.get("HOME"));
    if (!directory) return null;
    const { oauthAccount: account } = JSON.parse(await $.fs.read(`${directory}/.claude.json`));
    if (!account?.accountUuid || !account.organizationUuid || !account.emailAddress) return null;
    const bytes = new TextEncoder().encode(`${account.accountUuid}:${account.organizationUuid}`);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return {
      key: Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      email: account.emailAddress,
    };
  } catch {
    return null;
  }
}

/** The same rule as in relay.mjs. Variables that Claude Code's settings set are seen here too. */
async function usesOtherCredentials($) {
  const read = async (value) => String((await value) ?? "").trim();
  const on = async (value) => ["1", "true", "yes"].includes((await read(value)).toLowerCase());
  const baseUrl = (await read($.env.get("ANTHROPIC_BASE_URL"))).replace(/\/+$/, "").toLowerCase();
  return Boolean(
    (await read($.env.get("CLAUDE_CODE_OAUTH_TOKEN"))) ||
      (await read($.env.get("ANTHROPIC_API_KEY"))) ||
      (await read($.env.get("ANTHROPIC_AUTH_TOKEN"))) ||
      (await on($.env.get("CLAUDE_CODE_USE_BEDROCK"))) ||
      (await on($.env.get("CLAUDE_CODE_USE_VERTEX"))) ||
      (await on($.env.get("CLAUDE_CODE_USE_FOUNDRY"))) ||
      (baseUrl && baseUrl !== "https://api.anthropic.com"),
  );
}
