import { readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { hashAccountKey, isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { sharedCommand } from "../shared/launch-command.ts";
import { collectedAt, type AccountQuota, type BuiltIn, type QuotaWindow, type Snapshot } from "../shared/snapshot.ts";

const PRUNE_AFTER_MS = 30 * 86_400_000;
const WINDOW_IDS = ["five_hour", "seven_day"] as const;

const savedWindowSchema = z.object({
  usedPct: z.number(),
  resetsAt: z.iso.datetime(),
  observedAt: z.iso.datetime(),
});
/** Written by relay.mjs. */
const savedAccountSchema = z.object({
  version: z.literal(1),
  label: z.string(),
  plan: z.string().nullable(),
  windows: z.object({
    five_hour: savedWindowSchema.optional(),
    seven_day: savedWindowSchema.optional(),
  }),
  unrecognizedAt: z.string().nullable(),
});
type SavedAccount = z.infer<typeof savedAccountSchema>;

const claudeConfigSchema = z.object({
  oauthAccount: z.object({
    accountUuid: z.string().min(1),
    organizationUuid: z.string().min(1),
    emailAddress: z.string().min(1),
  }),
});
const providerSchema = z.object({
  extends: z.string().optional(),
  enabled: z.boolean().optional(),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
type Provider = z.infer<typeof providerSchema>;
const paseoConfigSchema = z.object({
  daemon: z.object({ usage: z.object({ enabled: z.boolean().optional() }).optional() }).optional(),
  agents: z.object({ providers: z.record(z.string(), providerSchema).optional() }).optional(),
});
type PaseoConfig = z.infer<typeof paseoConfigSchema>;

export interface SignedInAccount {
  key: string;
  label: string;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

const accountsDir = (dataDir: string) => path.join(dataDir, "accounts");

/** The claude.ai account signed in for this environment. Reads no credentials. */
export async function readSignedInAccount(
  env: Record<string, string | undefined>,
): Promise<SignedInAccount | null> {
  const directory = env.CLAUDE_CONFIG_DIR?.trim() || env.HOME || homedir();
  const parsed = claudeConfigSchema.safeParse(await readJson(path.join(directory, ".claude.json")));
  if (!parsed.success) return null;
  const { accountUuid, organizationUuid, emailAddress } = parsed.data.oauthAccount;
  return { key: hashAccountKey(`${accountUuid}:${organizationUuid}`), label: emailAddress };
}

function toWindow(id: QuotaWindow["id"], saved: SavedAccount["windows"], now: number): QuotaWindow[] {
  const window = saved[id];
  if (!window) return [];
  const open = Date.parse(window.resetsAt) > now;
  return [
    {
      id,
      usedPct: open ? window.usedPct : null,
      resetsAt: open ? window.resetsAt : null,
      observedAt: window.observedAt,
    },
  ];
}

export async function readAccount(
  dataDir: string,
  key: string,
  now = Date.now(),
): Promise<AccountQuota | null> {
  const parsed = savedAccountSchema.safeParse(await readJson(path.join(accountsDir(dataDir), `${key}.json`)));
  if (!parsed.success) return null;
  const { label, plan, unrecognizedAt } = parsed.data;
  const windows = WINDOW_IDS.flatMap((id) => toWindow(id, parsed.data.windows, now));
  return {
    key,
    label,
    plan,
    windows,
    collectedAt: collectedAt(windows),
    formatChanged: unrecognizedAt !== null,
    signedIn: false,
  };
}

/** Saved readings, and temporary copies a relay left behind when it was killed mid-write. */
async function listSavedFiles(dataDir: string): Promise<string[]> {
  const names = await readdir(accountsDir(dataDir)).catch(() => []);
  return names
    .filter((name) => /^[0-9a-f]{64}\.json(\.\d+\.tmp)?$/.test(name))
    .map((name) => path.join(accountsDir(dataDir), name));
}

async function readSavedKeys(dataDir: string): Promise<string[]> {
  const names = await readdir(accountsDir(dataDir)).catch(() => []);
  return names.flatMap((name) => /^([0-9a-f]{64})\.json$/.exec(name)?.[1] ?? []).sort();
}

/** The signed-in account, even before its first reading, then others with an open window. */
export async function listAccounts(
  dataDir: string,
  signedIn: SignedInAccount | null,
  now = Date.now(),
): Promise<AccountQuota[]> {
  const others = (await readSavedKeys(dataDir)).filter((key) => key !== signedIn?.key);
  const saved = await Promise.all(others.map((key) => readAccount(dataDir, key, now)));
  const open = saved.filter(
    (account): account is AccountQuota =>
      account?.windows.some((window) => window.resetsAt !== null) ?? false,
  );
  if (!signedIn) return open;
  const current = (await readAccount(dataDir, signedIn.key, now)) ?? {
    ...signedIn,
    plan: null,
    windows: [],
    collectedAt: null,
    formatChanged: false,
  };
  return [{ ...current, signedIn: true }, ...open];
}

/** Whether a session's quota is not that of the claude.ai login. relay.mjs applies the same rule. */
export function usesOtherCredentials(env: Record<string, string | undefined>): boolean {
  const read = (name: string) => env[name]?.trim() ?? "";
  const baseUrl = read("ANTHROPIC_BASE_URL").replace(/\/+$/, "").toLowerCase();
  return (
    ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].some(
      (name) => read(name) !== "",
    ) ||
    ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((name) =>
      ["1", "true", "yes"].includes(read(name).toLowerCase()),
    ) ||
    (baseUrl !== "" && baseUrl !== "https://api.anthropic.com")
  );
}

export async function pruneAccounts(dataDir: string, now = Date.now()): Promise<void> {
  for (const file of await listSavedFiles(dataDir)) {
    const info = await stat(file).catch(() => null);
    if (info && now - info.mtimeMs > PRUNE_AFTER_MS) await rm(file, { force: true });
  }
}

export async function deleteAccounts(dataDir: string): Promise<void> {
  for (const file of await listSavedFiles(dataDir)) await rm(file, { force: true });
}

async function readPaseoConfig(paseoHome: string): Promise<PaseoConfig | null> {
  const parsed = paseoConfigSchema.safeParse(await readJson(path.join(paseoHome, "config.json")));
  return parsed.success ? parsed.data : null;
}

/** The flags that make the built-in source skip the local login. */
const ISOLATING_FLAGS = ["--settings", "--setting-sources", "--bare"];

function exposesLogin(provider: Provider, base: Provider, env: NodeJS.ProcessEnv): boolean {
  const [command = "claude", ...args] = provider.command ?? base.command ?? [];
  const launch = { command, args };
  return (
    !isWrapperLaunch({ launch, expectedBinary: "claude", isolatingFlags: ISOLATING_FLAGS }) &&
    !usesOtherCredentials({ ...env, ...base.env, ...provider.env })
  );
}

/** Whether Paseo's own Claude source may query Anthropic, by the rules that source applies. */
export function builtInState(config: PaseoConfig | null, env: NodeJS.ProcessEnv): BuiltIn {
  const { claude = {}, ...others } = config?.agents?.providers ?? {};
  const disabled = claude.enabled === false;
  const candidates = Object.entries(others).filter(
    ([, provider]) => provider.extends === "claude" && provider.enabled !== false,
  );
  if (!disabled) candidates.unshift(["claude", claude]);
  const exposed = (list: [string, Provider][], base: Provider) =>
    list.filter(([, provider]) => exposesLogin(provider, base, env)).map(([id]) => id);
  const providers = exposed(candidates, claude);
  const restorable = exposed(
    candidates.flatMap(([id, provider]): [string, Provider][] => {
      const command = sharedCommand(provider.command);
      return command ? [[id, { ...provider, command }]] : [];
    }),
    claude,
  );
  // With the Claude provider disabled, the source falls back to the default login.
  if (!disabled && providers.length === 0) return { status: "off", providers, restorable };
  return { status: config?.daemon?.usage?.enabled === false ? "usage-off" : "active", providers, restorable };
}

export const readBuiltIn = async (paseoHome: string, env: NodeJS.ProcessEnv = process.env) =>
  builtInState(await readPaseoConfig(paseoHome), env);

export async function readSnapshot(input: {
  dataDir: string;
  paseoHome: string;
  env: Record<string, string | undefined>;
  showEmail: boolean;
}): Promise<Snapshot> {
  const config = await readPaseoConfig(input.paseoHome);
  const signedIn = await readSignedInAccount({ ...input.env, ...config?.agents?.providers?.claude?.env });
  return {
    accounts: await listAccounts(input.dataDir, signedIn),
    builtIn: builtInState(config, input.env),
    collects: process.platform !== "win32",
    showEmail: input.showEmail,
  };
}
