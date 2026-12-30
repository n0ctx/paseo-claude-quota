import path from "node:path";
import { hashAccountKey, isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { sharedCommand } from "../shared/launch-command.ts";
import type { BuiltIn } from "../shared/snapshot.ts";
import { homeDir } from "./home.ts";
import { readJson } from "./store.ts";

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
  /** The choices for an extra account, since Paseo 0.23. */
  instanceSettings: z.record(z.string(), z.unknown()).optional(),
});
export type Provider = z.infer<typeof providerSchema>;
const paseoConfigSchema = z.object({
  daemon: z.object({ usage: z.object({ enabled: z.boolean().optional() }).optional() }).optional(),
  agents: z.object({ providers: z.record(z.string(), providerSchema).optional() }).optional(),
});
export type PaseoConfig = z.infer<typeof paseoConfigSchema>;

export interface SignedInAccount {
  key: string;
  label: string;
}

/** The claude.ai account signed in for this environment. Reads no credentials. */
export async function readSignedInAccount(
  env: Record<string, string | undefined>,
): Promise<SignedInAccount | null> {
  const directory = env.CLAUDE_CONFIG_DIR?.trim() || homeDir(env);
  const parsed = claudeConfigSchema.safeParse(await readJson(path.join(directory, ".claude.json")));
  if (!parsed.success) return null;
  const { accountUuid, organizationUuid, emailAddress } = parsed.data.oauthAccount;
  return { key: hashAccountKey(`${accountUuid}:${organizationUuid}`), label: emailAddress };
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

export async function readPaseoConfig(paseoHome: string): Promise<PaseoConfig | null> {
  const parsed = paseoConfigSchema.safeParse(await readJson(path.join(paseoHome, "config.json")));
  return parsed.success ? parsed.data : null;
}

export const providerCommands = (config: PaseoConfig): Record<string, string[]> =>
  Object.fromEntries(
    Object.entries(config.agents?.providers ?? {}).flatMap(([id, { command }]) => (command ? [[id, command]] : [])),
  );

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
