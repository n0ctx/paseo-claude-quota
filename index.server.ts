import { homedir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { deleteAccounts, pruneAccounts, readSnapshot } from "./server/accounts.ts";
import { relayWrap } from "./server/launch.ts";
import { discover, fetchReport, inputSchema } from "./server/usage.ts";
import { watchSnapshot } from "./server/watch.ts";
import { displaySettings, fallbackDisplay, STALE_AFTER_MS } from "./shared/settings.ts";
import { deleteReadings, quotaWatch, recheck } from "./shared/snapshot.ts";

export default function contribute(server: PluginServerContext) {
  const paseoHome = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const dataDir = path.join(paseoHome, "plugin-data", "claude-quota");
  const settings = server.registerSettings(displaySettings);
  const readDisplay = async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : fallbackDisplay;
  };

  void pruneAccounts(dataDir).catch((error) => console.error("Could not prune old quota files", error));

  server.addHook("agent.open.before", async ({ request }) => {
    const wrap = relayWrap(request, dataDir);
    return wrap ? { ...request, wrap } : undefined;
  });

  server.registerUsageSource({
    id: "claude-quota",
    // Paseo's own source is "Claude", and both can be on.
    label: "Claude Quota",
    icon: "shared/icon.svg",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    cacheTtlMs: 15_000,
    input: inputSchema,
    discover: async (scope) => discover(scope, dataDir, process.env, (await readDisplay()).showEmail),
    fetch: async (input) => {
      const { staleAfter } = await readDisplay();
      return fetchReport(input, dataDir, STALE_AFTER_MS[staleAfter]);
    },
  });

  const rechecks = new Set<() => void>();
  server.handle(quotaWatch, (_input, { push }) =>
    watchSnapshot(
      dataDir,
      async () => readSnapshot({ dataDir, paseoHome, env: process.env, showEmail: (await readDisplay()).showEmail }),
      (snapshot) => void push(snapshot),
      (listener) => {
        rechecks.add(listener);
        const unsubscribe = settings.subscribe(listener);
        return () => {
          rechecks.delete(listener);
          unsubscribe();
        };
      },
    ),
  );

  server.handle(recheck, () => {
    for (const listener of rechecks) listener();
    return {};
  });

  server.handle(deleteReadings, async () => {
    await deleteAccounts(dataDir);
    return {};
  });

  return () => {};
}
