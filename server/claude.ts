import path from "node:path";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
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
  env: z.record(z.string(), z.string()).optional(),
  /** The choices for an extra account, since Paseo 0.23. */
  instanceSettings: z.record(z.string(), z.unknown()).optional(),
});
export type Provider = z.infer<typeof providerSchema>;
const paseoConfigSchema = z.object({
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
