import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { HARNESSES, replacedSchema, type Harness, type Reading, type SavedWindow } from "../shared/quota.ts";

const PRUNE_AFTER_MS = 30 * 86_400_000;

const savedWindowSchema = z.object({
  usedPct: z.number(),
  resetsAt: z.iso.datetime(),
  observedAt: z.iso.datetime(),
  replaced: replacedSchema.nullish(),
});
/** Written by relay.mjs and pi-extension.mjs, each to files of its own. */
const savedSchema = z.object({
  version: z.literal(1),
  label: z.string(),
  plan: z.string().nullable(),
  windows: z.record(z.string(), savedWindowSchema),
  completeAt: z.iso.datetime().nullish(),
  limitReached: z.object({ at: z.iso.datetime(), resetsAt: z.iso.datetime().nullable() }).nullish(),
  unrecognizedAt: z.iso.datetime().nullable(),
});
type Saved = z.infer<typeof savedSchema>;

/** One file for each user, and one for replies that name none. */
const PI_FILE = /^chatgpt\.pi\.(?:unknown|([0-9a-f]{64}))$/;

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** The ID Paseo's own links use for this host. */
export async function readHostId(paseoHome: string): Promise<string | undefined> {
  const text = await readFile(path.join(paseoHome, "server-id"), "utf8").catch(() => "");
  return text.trim() || undefined;
}

const accountsDir = (dataDir: string) => path.join(dataDir, "accounts");

const HOUR_S = 3600;
const CLAUDE_LENGTHS = { five_hour: 5 * HOUR_S, seven_day: 168 * HOUR_S };

/** Claude puts the length first, then what the limit is on: "seven_day", "seven_day_fable". */
function claudeWindow(id: string): Pick<SavedWindow, "durationSeconds" | "scope"> {
  for (const [name, durationSeconds] of Object.entries(CLAUDE_LENGTHS)) {
    if (id === name) return { durationSeconds, scope: null };
    if (id.startsWith(`${name}_`)) return { durationSeconds, scope: titled(id.slice(name.length + 1)) };
  }
  return { durationSeconds: null, scope: titled(id) };
}

/** ChatGPT names a limit and gives its length apart. "codex" covers everything Codex does. */
export function chatgptWindow(limit: string, minutes: number): Pick<SavedWindow, "id" | "durationSeconds" | "scope"> {
  return { id: `${limit}:${minutes}`, durationSeconds: minutes * 60, scope: limit === "codex" ? null : titled(limit) };
}

const titled = (id: string) =>
  id.split(/[_\-\s]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

export const chatgptPlan = (plan: string | null | undefined) =>
  plan ? `ChatGPT ${plan === "prolite" ? "Pro Lite" : titled(plan)}` : null;

function toReading(name: string, saved: Saved): Reading {
  const piFile = PI_FILE.exec(name);
  const pi = piFile !== null;
  const windows = Object.entries(saved.windows).map(([id, window]): SavedWindow => {
    const [limit = "", minutes] = id.split(":");
    const saved = { ...window, replaced: window.replaced ?? null };
    return pi ? { ...saved, ...chatgptWindow(limit, Number(minutes)) } : { ...saved, id, ...claudeWindow(id) };
  });
  return {
    subscription: pi ? "chatgpt" : "claude",
    harness: pi ? "pi" : "claude-code",
    key: pi ? null : name.slice(0, 64),
    ...(piFile?.[1] ? { userKey: piFile[1] } : {}),
    label: saved.label,
    plan: pi ? chatgptPlan(saved.plan) : saved.plan,
    windows,
    completeAt: saved.completeAt ?? null,
    limitReached: saved.limitReached ?? null,
    formatChanged: saved.unrecognizedAt !== null,
    signedIn: false,
  };
}

/** "terminal" is for Claude sessions outside the relay. They report fewer limits. */
const SAVED_NAME = "(?:[0-9a-f]{64}(?:\\.terminal)?|chatgpt\\.pi\\.(?:unknown|[0-9a-f]{64}))";

async function listNames(dataDir: string, pattern: string): Promise<string[]> {
  const names = await readdir(accountsDir(dataDir)).catch(() => []);
  return names.filter((name) => new RegExp(`^${pattern}$`).test(name)).sort();
}

async function readSaved(dataDir: string, file: string): Promise<Saved | null> {
  const parsed = savedSchema.safeParse(await readJson(path.join(accountsDir(dataDir), file)));
  return parsed.success ? parsed.data : null;
}

export async function readSavedReadings(dataDir: string): Promise<Reading[]> {
  const files = await listNames(dataDir, `${SAVED_NAME}\\.json`);
  const saved = await Promise.all(files.map((file) => readSaved(dataDir, file)));
  return saved.flatMap((entry, index) => (entry ? [toReading(files[index]!.slice(0, -".json".length), entry)] : []));
}

/** The saved files, and temporary copies a collector left behind when it was killed mid-write. */
const listFiles = (dataDir: string) => listNames(dataDir, `${SAVED_NAME}\\.json(?:\\.\\d+\\.tmp)?`);

export async function pruneReadings(dataDir: string, now = Date.now()): Promise<void> {
  for (const file of await listFiles(dataDir)) {
    const saved = await readSaved(dataDir, file);
    const times = saved
      ? [...Object.values(saved.windows).map((w) => w.observedAt), saved.limitReached?.at, saved.unrecognizedAt]
      : [];
    const newest = Math.max(0, ...times.map((at) => Date.parse(at ?? "") || 0));
    if (now - newest > PRUNE_AFTER_MS) await rm(path.join(accountsDir(dataDir), file), { force: true });
  }
}

/** Codex keeps its own files, so its readings are hidden from this time on instead of removed. */
const deletedFile = (dataDir: string) => path.join(dataDir, "deleted.json");

export async function deleteSavedReadings(dataDir: string, now = Date.now()): Promise<void> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(deletedFile(dataDir), JSON.stringify({ at: new Date(now).toISOString() }), { mode: 0o600 });
  for (const file of await listFiles(dataDir)) await rm(path.join(accountsDir(dataDir), file), { force: true });
}

export async function readDeletedAt(dataDir: string): Promise<number> {
  const parsed = z.object({ at: z.iso.datetime() }).safeParse(await readJson(deletedFile(dataDir)));
  return parsed.success ? Date.parse(parsed.data.at) : 0;
}

const languageFile = (dataDir: string) => path.join(dataDir, "language.json");

export function saveLanguage(dataDir: string, locale: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(languageFile(dataDir), JSON.stringify({ locale }), { mode: 0o600 });
}

export async function readLanguage(dataDir: string): Promise<string> {
  const parsed = z.object({ locale: z.string() }).safeParse(await readJson(languageFile(dataDir)));
  return parsed.success ? parsed.data.locale : "en";
}

/** Collectors in running sessions cannot see the settings, so each looks for a file before it saves. */
export function markHarnesses(dataDir: string, harnesses: Record<Harness, boolean>): void {
  for (const harness of HARNESSES) {
    const file = path.join(dataDir, `off-${harness}`);
    if (harnesses[harness]) rmSync(file, { force: true });
    else if (!existsSync(file)) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, "", { mode: 0o600 });
    }
  }
}
