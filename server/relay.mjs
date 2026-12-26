// Runs between Paseo and Claude Code: `node relay.mjs <dataDir> <command> [...args]`.
//
// Claude's stdout is passed through unchanged. A copy is searched for `rate_limit_event`, and only
// the quota numbers are saved. Collection may fail; the session may not, so every collection error
// is swallowed. This file must stay self-contained: the plugin writes it to disk on its own.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_WINDOWS = 20;

/** How long Claude may take to stop. The Agent SDK kills this process after five seconds. */
const STOP_GRACE_MS = 4000;
/** After Claude exits, how long its output may stay silent, or last, before the session ends. */
const TAIL_IDLE_MS = 500;
const TAIL_MAX_MS = 2000;

const [dataDir, command, ...args] = process.argv.slice(2);
const env = { ...process.env };
// Set only to make Paseo's Electron helper run this file. A command that is itself that helper
// needs it too.
if (command !== process.execPath) delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(command, args, { stdio: ["inherit", "pipe", "inherit"], env });
/** Claude's exit code or signal, once it has exited. */
let ended = null;
let finishing = false;
let blocked = false;
let lastOutputAt = 0;

child.stdout.on("data", (chunk) => {
  lastOutputAt = Date.now();
  if (!process.stdout.write(chunk)) {
    blocked = true;
    child.stdout.pause();
    process.stdout.once("drain", () => {
      blocked = false;
      child.stdout.resume();
    });
  }
  inspect(chunk);
});

process.stdout.on("error", () => {
  // Paseo is gone. Keep emptying the pipe, or Claude blocks on a full one and never stops.
  blocked = false;
  child.stdout.removeAllListeners("data");
  child.stdout.resume();
  stop("SIGTERM");
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => stop(signal));

child.on("error", (error) => {
  if (child.pid !== undefined) return;
  process.stderr.write(`Could not start ${command}: ${error.message}\n`, () => process.exit(127));
});
child.on("exit", (code, signal) => {
  ended = { code, signal, at: Date.now() };
  // A process that Claude started can hold the pipe open, so `close` may never come.
  setInterval(() => {
    const now = Date.now();
    const silent = now - Math.max(lastOutputAt, ended.at) > TAIL_IDLE_MS;
    if (!blocked && (silent || now - ended.at > TAIL_MAX_MS)) finish();
  }, 100);
});
child.on("close", () => {
  if (ended) finish();
});

function stop(signal) {
  if (ended) return finish();
  child.kill(signal);
  if (signal !== "SIGINT") setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS).unref();
}

/** Ends this process the way Claude ended, after the last output has been delivered. */
function finish() {
  if (finishing) return;
  finishing = true;
  child.stdout.destroy();
  process.stdout.write("", () => {
    const { code, signal } = ended;
    if (!signal) process.exit(code ?? 1);
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    // Node ignores some signals, such as SIGPIPE.
    setTimeout(() => process.exit(128 + constants.signals[signal]), 100);
  });
}

// --- Collection -----------------------------------------------------------------------------------

let pending = [];
let pendingBytes = 0;
let oversized = false;
/** The account this session signed in with, from Claude's `initialize` reply. */
let sessionAccount = null;
/** The last quota event saved for this account. Claude sends another only when the quota changes. */
let latestInfo = null;
let configCache = { mtimeMs: -1, account: null };

function inspect(chunk) {
  try {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      keep(chunk.subarray(start, end));
      const line = oversized ? null : Buffer.concat(pending);
      pending = [];
      pendingBytes = 0;
      oversized = false;
      start = end + 1;
      if (line) readLine(line);
    }
    keep(chunk.subarray(start));
  } catch {
    // Never let collection affect the session.
  }
}

function keep(part) {
  if (oversized || part.length === 0) return;
  pendingBytes += part.length;
  if (pendingBytes > MAX_LINE_BYTES) {
    oversized = true;
    pending = [];
    return;
  }
  pending.push(part);
}

function readLine(line) {
  const mayBeEvent = line.includes('"rate_limit_event"');
  const mayBeResult = latestInfo !== null && line.includes('"result"');
  const mayBeAccount = !sessionAccount && line.includes('"control_response"');
  if (!mayBeEvent && !mayBeResult && !mayBeAccount) return;
  let message;
  try {
    message = JSON.parse(line.toString("utf8"));
  } catch {
    return;
  }
  // Chat content can quote either name, so only the top-level type counts.
  if (message?.type === "control_response") sessionAccount ??= message.response?.response?.account ?? null;
  if (message?.type === "rate_limit_event") {
    latestInfo = null;
    if (save(message.rate_limit_info)) latestInfo = message.rate_limit_info;
  }
  // A finished reply without a new event confirms the last numbers. Local commands use no tokens
  // and confirm nothing.
  if (message?.type === "result" && !message.is_error && message.usage?.output_tokens > 0) {
    confirm(latestInfo);
  }
}

/** Renews the time of saved numbers that still match. Another session may have saved newer ones. */
function confirm(info) {
  const account = attributableAccount();
  if (!account || !info) return;
  const file = accountFile(account);
  const saved = readSaved(file);
  let matched = false;
  for (const [name, seen] of Object.entries(readWindows(info.unifiedWindows, new Date()).windows)) {
    const window = saved.windows[name];
    if (window?.usedPct !== seen.usedPct || window.resetsAt !== seen.resetsAt) continue;
    window.observedAt = seen.observedAt;
    matched = true;
  }
  if (matched) write(file, saved);
}

const accountFile = ({ key }) => join(dataDir, "accounts", `${key}.json`);

/** Returns whether the event was saved. */
function save(info) {
  const account = attributableAccount();
  if (!account || !info || typeof info !== "object") return false;
  const known = info.unifiedWindows && typeof info.unifiedWindows === "object";
  const now = new Date();
  const { windows, complete } = readWindows(info.unifiedWindows, now);
  if (known && Object.keys(windows).length === 0) return false;
  const file = accountFile(account);
  const previous = readSaved(file);
  const next = {
    version: 1,
    label: account.email,
    plan: sessionAccount.subscriptionType ?? null,
    windows: {
      ...previous.windows,
      ...Object.fromEntries(Object.entries(windows).map(([name, next]) => [name, follow(previous.windows[name], next)])),
    },
    // Claude lists every limit the account has, so an older one that is missing here is gone.
    completeAt: complete ? now.toISOString() : (previous.completeAt ?? null),
    unrecognizedAt: known ? null : now.toISOString(),
  };
  write(file, next);
  return true;
}

/** Remembers the period before this one. The same rule as `replacedBy` in shared/quota.ts. */
function follow(saved, next) {
  if (!saved) return next;
  const same = Math.abs(Date.parse(saved.resetsAt) - Date.parse(next.resetsAt)) <= 60_000;
  const replaced =
    saved.usedPct === 0 || same ? saved.replaced : { usedPct: saved.usedPct, resetsAt: saved.resetsAt };
  return replaced ? { ...next, replaced } : next;
}

function write(file, next) {
  mkdirSync(join(dataDir, "accounts"), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** `complete` is false if any limit was unreadable, because it then only looks missing. */
function readWindows(unified, now) {
  const windows = {};
  const limits = Object.entries(unified ?? {}).filter(([, limit]) => limit && typeof limit === "object");
  let complete = limits.length > 0 && limits.length <= MAX_WINDOWS;
  for (const [name, { utilization, resetsAt, status }] of limits.slice(0, MAX_WINDOWS)) {
    const readable = /^\w{1,60}$/.test(name) && Number.isFinite(utilization) && utilization >= 0;
    // Seconds. A larger number is another unit, and makes a date the plugin cannot read back.
    const upcoming = resetsAt * 1000 > now.getTime() && resetsAt <= 1e11;
    if (!readable || !upcoming) {
      complete = false;
      continue;
    }
    windows[name] = {
      // Claude can refuse a reply just short of 100%, so its verdict counts over the number.
      usedPct: Math.max(status === "rejected" ? 100 : 0, Math.round(utilization * 1000) / 10),
      resetsAt: new Date(resetsAt * 1000).toISOString(),
      observedAt: now.toISOString(),
    };
  }
  return { windows, complete };
}

function readSaved(file) {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved?.version === 1 && saved.windows && typeof saved.windows === "object") return saved;
  } catch {
    // Missing or damaged: start again from this event.
  }
  return { windows: {} };
}

/**
 * The account the current event belongs to, or null when that is not certain.
 *
 * The event names no account. A running session also adopts a new login while its `initialize` reply
 * still names the old one, so both records must agree before a number is saved.
 */
function attributableAccount() {
  // The user can turn Claude off in the settings while this session runs.
  if (existsSync(join(dataDir, "off-claude-code"))) return null;
  if (usesOtherCredentials() || !sessionAccount?.email) return null;
  const current = readConfigAccount();
  if (!current) return null;
  const sameEmail = current.email.toLowerCase() === sessionAccount.email.toLowerCase();
  const sameOrganization = (current.organization ?? "") === (sessionAccount.organization ?? "");
  return sameEmail && sameOrganization ? current : null;
}

/** Claude also applies the `env` block of its settings files, which this process cannot see. */
function usesOtherCredentials() {
  const effective = { ...readSettingsEnv(), ...env };
  const read = (name) => String(effective[name] ?? "").trim();
  const has = (name) => read(name) !== "";
  const on = (name) => ["1", "true", "yes"].includes(read(name).toLowerCase());
  const baseUrl = read("ANTHROPIC_BASE_URL").replace(/\/+$/, "").toLowerCase();
  return (
    has("CLAUDE_CODE_OAUTH_TOKEN") ||
    has("ANTHROPIC_API_KEY") ||
    has("ANTHROPIC_AUTH_TOKEN") ||
    on("CLAUDE_CODE_USE_BEDROCK") ||
    on("CLAUDE_CODE_USE_VERTEX") ||
    on("CLAUDE_CODE_USE_FOUNDRY") ||
    Boolean(baseUrl && baseUrl !== "https://api.anthropic.com")
  );
}

function readSettingsEnv() {
  const user = env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME || homedir(), ".claude");
  const project = join(process.cwd(), ".claude");
  const files = [
    join(user, "settings.json"),
    join(project, "settings.json"),
    join(project, "settings.local.json"),
  ];
  return Object.assign({}, ...files.map((file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8")).env;
    } catch {
      return {};
    }
  }));
}

/** Reads `oauthAccount` only. The file can hold other secrets, so nothing else leaves this function. */
function readConfigAccount() {
  const file = join(env.CLAUDE_CONFIG_DIR?.trim() || env.HOME || homedir(), ".claude.json");
  const { mtimeMs } = statSync(file);
  if (mtimeMs !== configCache.mtimeMs) {
    const { oauthAccount: account } = JSON.parse(readFileSync(file, "utf8"));
    const complete = account?.accountUuid && account.organizationUuid && account.emailAddress;
    configCache = {
      mtimeMs,
      account: complete
        ? {
            key: createHash("sha256")
              .update(`${account.accountUuid}:${account.organizationUuid}`)
              .digest("hex"),
            email: account.emailAddress,
            organization: account.organizationName,
          }
        : null,
    };
  }
  return configCache.account;
}
