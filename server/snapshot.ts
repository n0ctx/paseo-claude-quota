import path from "node:path";
import { HARNESSES, type Harness, type Reading } from "../shared/quota.ts";
import type { Health, Snapshot } from "../shared/snapshot.ts";
import { readPaseoConfig, readSignedInAccount, type PaseoConfig } from "./claude.ts";
import type { CodexQuota } from "./codex.ts";
import { homeDir, paseoHomeOf } from "./home.ts";
import { accountFolder } from "./providers.ts";
import { readSavedReadings } from "./store.ts";
import type { TerminalHarness, TerminalState } from "./terminals.ts";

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
  hostId: string | undefined;
  health: (harness: Harness) => Health;
  terminals: Partial<Record<TerminalHarness, TerminalState>>;
}): Promise<Snapshot> {
  const config = await readPaseoConfig(input.paseoHome);
  const readings = await readReadings(input.dataDir, input.codex, claudeEnv(config, input.env));
  return {
    // Other hosts show these too, so what is turned off here stays here.
    readings: readings.filter(({ harness }) => input.harnesses[harness]),
    harnesses: input.harnesses,
    // For apps still on 0.0.5 or older, which show nothing without it. With empty lists they offer no switch.
    builtIn: { status: "off", providers: [], restorable: [] },
    // For apps with 0.0.3 or older, which read false as "nothing is collected here".
    wraps: true,
    hostId: input.hostId,
    health: Object.fromEntries(HARNESSES.filter((name) => input.harnesses[name]).map((name) => [name, input.health(name)])),
    terminals: input.terminals,
    showEmail: input.showEmail,
  };
}

/** What Claude sessions start with, which can point to another login than the daemon's own. */
export const claudeEnv = (config: PaseoConfig | null, env: Env): Env => ({ ...env, ...config?.agents?.providers?.claude?.env });

/** Every Codex home that Paseo's Codex providers use. */
export function codexHomes(config: PaseoConfig | null, env: Env, platform = process.platform): string[] {
  const base = env.CODEX_HOME || path.join(homeDir(env, platform), ".codex");
  const own = Object.entries(config?.agents?.providers ?? {})
    .filter(([id, provider]) => id === "codex" || provider.extends === "codex")
    .flatMap(([id, provider]) => accountFolder(id, provider, paseoHomeOf(env, platform)) ?? []);
  const resolved = [base, ...own].map((directory) => path.resolve(directory));
  // Windows does not tell cases apart, and the same folder read twice would count twice.
  return [...new Set(platform === "win32" ? resolved.map((directory) => directory.toLowerCase()) : resolved)];
}
