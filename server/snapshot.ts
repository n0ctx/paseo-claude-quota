import path from "node:path";
import type { Harness, Reading } from "../shared/quota.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import { builtInState, readPaseoConfig, readSignedInAccount, type PaseoConfig } from "./claude.ts";
import type { CodexQuota } from "./codex.ts";
import { readSavedReadings } from "./store.ts";

type Env = Record<string, string | undefined>;

/** Everything collected on this host, with the signed-in Claude account even before its first reading. */
export async function readReadings(dataDir: string, codex: Pick<CodexQuota, "readings">, claudeEnv: Env): Promise<Reading[]> {
  const [saved, signedIn] = await Promise.all([readSavedReadings(dataDir), readSignedInAccount(claudeEnv)]);
  const readings = [...saved, ...codex.readings()];
  if (!signedIn) return readings;
  const current: Reading = readings.find(({ key }) => key === signedIn.key) ?? {
    subscription: "claude",
    harness: "claude-code",
    key: signedIn.key,
    label: signedIn.label,
    plan: null,
    windows: [],
    completeAt: null,
    limitReached: null,
    formatChanged: false,
    signedIn: true,
  };
  return [{ ...current, signedIn: true }, ...readings.filter((reading) => reading !== current)];
}

export async function readSnapshot(input: {
  dataDir: string;
  paseoHome: string;
  env: Env;
  codex: Pick<CodexQuota, "readings">;
  harnesses: Record<Harness, boolean>;
  showEmail: boolean;
}): Promise<Snapshot> {
  const config = await readPaseoConfig(input.paseoHome);
  const readings = await readReadings(input.dataDir, input.codex, claudeEnv(config, input.env));
  return {
    // Other hosts show these too, so what is turned off here stays here.
    readings: readings.filter(({ harness }) => input.harnesses[harness]),
    harnesses: input.harnesses,
    builtIn: builtInState(config, input.env),
    wraps: process.platform !== "win32",
    showEmail: input.showEmail,
  };
}

/** What Claude sessions start with, which can point to another login than the daemon's own. */
export const claudeEnv = (config: PaseoConfig | null, env: Env): Env => ({ ...env, ...config?.agents?.providers?.claude?.env });

/** Every Codex home that Paseo's Codex providers use. */
export function codexHomes(config: PaseoConfig | null, env: Env, home: string): string[] {
  const base = env.CODEX_HOME || path.join(env.HOME || home, ".codex");
  const own = Object.entries(config?.agents?.providers ?? {}).flatMap(([id, provider]) =>
    (id === "codex" || provider.extends === "codex") && provider.env?.CODEX_HOME ? [provider.env.CODEX_HOME] : [],
  );
  return [...new Set([base, ...own].map((directory) => path.resolve(directory)))];
}
