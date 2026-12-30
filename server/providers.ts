import os from "node:os";
import path from "node:path";
import type { Harness } from "../shared/quota.ts";
import { usesOtherCredentials, type PaseoConfig, type Provider } from "./claude.ts";

/** The harness behind each of Paseo's own providers. */
const HARNESS_OF = new Map<string, Harness>([["claude", "claude-code"], ["codex", "codex"], ["pi", "pi"]]);
/** Where Paseo saves the folder of an extra account, and the variable that wins over it. */
const FOLDER_OF = { claude: ["configDir", "CLAUDE_CONFIG_DIR"], codex: ["codexHome", "CODEX_HOME"] } as const;

export interface SessionProvider {
  /** Paseo's own provider that runs the session. */
  base: string;
  harness: Harness;
  /** Added by the user, such as a second account. */
  custom: boolean;
  /** The folder an extra account has to itself. */
  folder: string | undefined;
}

export const isOwnProvider = (id: string) => HARNESS_OF.has(id);

/** What runs a session on this provider, or undefined if it spends no subscription this plugin reads. */
export function sessionProvider(config: PaseoConfig | null, id: string, paseoHome: string): SessionProvider | undefined {
  const own = HARNESS_OF.get(id);
  if (own) return { base: id, harness: own, custom: false, folder: undefined };
  const provider = config?.agents?.providers?.[id];
  const harness = HARNESS_OF.get(provider?.extends ?? "");
  if (!provider?.extends || !harness || paysOtherwise(provider)) return;
  return { base: provider.extends, harness, custom: true, folder: accountFolder(id, provider, paseoHome) };
}

/** An API key or another service, whose replies bring no quota. */
function paysOtherwise({ extends: base, env = {}, instanceSettings: { credentialSource, baseUrl } = {} }: Provider): boolean {
  if (typeof credentialSource === "string" && credentialSource !== "cli_login") return true;
  if (typeof baseUrl === "string" && baseUrl.trim()) return true;
  return base === "claude" ? usesOtherCredentials(env) : Boolean(env.OPENAI_BASE_URL?.trim());
}

/** The folder of an extra account, by the rules Paseo starts it with since 0.23. */
export function accountFolder(id: string, provider: Provider, paseoHome: string): string | undefined {
  const base = id === "claude" || id === "codex" ? id : provider.extends;
  if (base !== "claude" && base !== "codex") return;
  const [setting, variable] = FOLDER_OF[base];
  if (provider.env?.[variable]) return provider.env[variable];
  const choice = provider.instanceSettings?.[setting];
  if (typeof choice !== "object" || choice === null) return;
  const { mode, path: folder } = choice as { mode?: unknown; path?: unknown };
  if (mode === "managed") return path.join(paseoHome, "providers", id);
  return mode === "custom" && typeof folder === "string" && folder ? path.resolve(folder.replace(/^~(?=$|[\\/])/, os.homedir())) : undefined;
}
