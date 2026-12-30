import path from "node:path";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { QuotaAlerts } from "./server/alerts.ts";
import { providerCommands, readPaseoConfig, readSignedInAccount, usesOtherCredentials } from "./server/claude.ts";
import { CodexQuota, watchCodex } from "./server/codex.ts";
import { CollectorHealth } from "./server/health.ts";
import { paseoHomeOf } from "./server/home.ts";
import { collectorLaunch, piCollector } from "./server/launch.ts";
import { sessionProvider } from "./server/providers.ts";
import { claudeEnv, codexHomes, readReadings, readSnapshot } from "./server/snapshot.ts";
import { deleteSavedReadings, markHarnesses, pruneReadings, readDeletedAt, readHostId, readLanguage, saveLanguage } from "./server/store.ts";
import { applyTerminal, type TerminalHarness, type TerminalState } from "./server/terminals.ts";
import { chatgptSessionAccount, inputSchema, listAccounts, report, toUsageAccount } from "./server/usage.ts";
import { watchSnapshot } from "./server/watch.ts";
import { HARNESSES, type Harness, type Subscription } from "./shared/quota.ts";
import { displaySettings, fallbackDisplay, STALE_AFTER_MS, type Display } from "./shared/settings.ts";
import { deleteReadings, quotaWatch, recheck, setLanguage } from "./shared/snapshot.ts";
import type { HostReadings } from "./shared/view.ts";

export default function contribute(server: PluginServerContext) {
  const { env } = process;
  const paseoHome = paseoHomeOf(env);
  const dataDir = path.join(paseoHome, "plugin-data", "claude-quota");
  const settings = server.registerSettings(displaySettings);
  /** Null when the saved choices cannot be read. Never throws: sessions wait for this when they open. */
  const readSaved = async (): Promise<Display | null> => {
    try {
      const state = await settings.read();
      return state.status === "ready" ? state.values : null;
    } catch (error) {
      console.error("Could not read the settings", error);
      return null;
    }
  };
  const readDisplay = async () => (await readSaved()) ?? fallbackDisplay;

  const codex = new CodexQuota();
  const health = new CollectorHealth(async (harness) => {
    const readings = harness === "codex" ? codex.readings() : await readReadings(dataDir, codex, {});
    const times = readings.filter((r) => r.harness === harness).flatMap((r) => [...r.windows.map((w) => w.observedAt), r.limitReached?.at ?? ""]);
    return Math.max(0, ...times.map((at) => Date.parse(at) || 0));
  });
  const terminals: Partial<Record<TerminalHarness, TerminalState>> = {};
  let stopped = false;
  let stopCodex: (() => void) | undefined;
  let watchedHomes = "";
  const rechecks = new Set<() => void>();
  /** Starts or stops collecting to match the settings. One at a time, so the last choice wins. */
  let applying = Promise.resolve();
  const applyHarnesses = () => {
    applying = applying
      .then(async () => {
        const homes = codexHomes(await readPaseoConfig(paseoHome), env);
        const saved = await readSaved();
        // Unknown choices change nothing, so a harness that is off stays off.
        if (!saved || stopped) return;
        if (saved.harnesses.codex) {
          // An account added since then has a folder of its own.
          if (homes.join("\n") !== watchedHomes) stopCodex?.();
          if (homes.join("\n") !== watchedHomes || !stopCodex) stopCodex = watchCodex(codex, homes);
          watchedHomes = homes.join("\n");
        } else {
          stopCodex?.();
          stopCodex = undefined;
        }
        markHarnesses(dataDir, saved.harnesses);
        for (const harness of ["claude-code", "pi"] as const) {
          const on = saved.terminals[harness] && saved.harnesses[harness];
          const state = applyTerminal(harness, on, env, dataDir, () => piCollector(dataDir));
          if (state) terminals[harness] = state;
          else delete terminals[harness];
        }
        for (const harness of HARNESSES) if (!saved.harnesses[harness]) health.off(harness);
        if (process.platform === "win32") {
          if (terminals.pi !== "on") health.set("pi", "unsupported");
          else if (health.of("pi") === "unsupported") health.set("pi", "waiting");
        }
        for (const listener of rechecks) listener();
      })
      .catch((error) => console.error("Could not apply the choice of harnesses", error));
  };
  void readDeletedAt(dataDir)
    .then((at) => codex.ignore(at))
    .finally(applyHarnesses);
  const unsubscribeSettings = settings.subscribe(applyHarnesses);
  void pruneReadings(dataDir).catch((error) => console.error("Could not prune old quota files", error));

  /** Providers added by the user that Paseo can start with a wrap. It refuses to open a session on any other. */
  const wrappable = new Set<string>();
  const canWrap = async (id: string, paseo: PluginHookContext["paseo"]) => {
    if (wrappable.has(id)) return true;
    const answer = await Promise.race([
      paseo.providers.snapshot().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000).unref()),
    ]);
    if (!answer?.entries.some((entry) => entry.provider === id && entry.launchWrap)) return false;
    wrappable.add(id);
    return true;
  };

  server.addHook("agent.open.before", async ({ request: opened }, { paseo }) => {
    const config = await readPaseoConfig(paseoHome);
    const provider = sessionProvider(config, opened.provider, paseoHome);
    if (!provider) return;
    if (provider.harness === "codex" && codexHomes(config, env).join("\n") !== watchedHomes) applyHarnesses();
    if (provider.custom && provider.harness !== "codex" && process.platform !== "win32" && !(await canWrap(opened.provider, paseo))) return;
    const request = { ...opened, provider: provider.base };
    // What is installed for terminals loads in Paseo's sessions as well.
    const installed = request.provider === "pi" ? terminals.pi : request.provider === "claude" ? terminals["claude-code"] : undefined;
    const sameFolder = !provider.folder && (request.env.CLAUDE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR) === env.CLAUDE_CONFIG_DIR;
    // Claude Code runs only one of two mods with the same name, and lists the other as an error.
    const loads = process.platform === "win32" && request.provider === "claude" && installed === "on" && sameFolder;
    const failed = (harness: Harness) => health.set(harness, "failed");
    const change = loads ? undefined : collectorLaunch(request, dataDir, (await readDisplay()).harnesses, failed);
    if (request.purpose === "interactive") {
      health.opened(provider.harness, request.agentId, change !== undefined || (installed === "on" && !provider.folder));
    }
    return change && { ...opened, ...change };
  });
  server.addHook("agent.close.after", async ({ agent }) => health.closed(agent.id));
  server.addHook("agent.turn.before", async ({ agent }) => health.turnStarted(agent.id));
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (outcome.kind !== "completed") return;
    try {
      const provider = sessionProvider(await readPaseoConfig(paseoHome), agent.provider, paseoHome);
      if (!provider) return;
      const { harness, base } = provider;
      if (!(await readDisplay()).harnesses[harness]) return;
      // Pi can run on any provider. Only the ones it reaches with a ChatGPT login report quota.
      const model = base === "pi" ? (await paseo.agents.ref(agent.id).refresh())?.agent.model : null;
      if (base === "pi" && !/^openai(?:-codex)?\//.test(model ?? "")) return;
      await health.turnFinished(harness, agent.id);
    } catch (error) {
      console.error("Could not check whether quota was collected", (error as Error).name);
    }
  });

  const readHost = async (sessionEnv?: Record<string, string | undefined>): Promise<HostReadings> => {
    const { harnesses, showEmail } = await readDisplay();
    const claude = sessionEnv ?? claudeEnv(await readPaseoConfig(paseoHome), env);
    return { readings: await readReadings(dataDir, codex, claude), harnesses, showEmail };
  };
  const alerts = new QuotaAlerts(dataDir, (input) => server.notifications.send(input));
  const stopAlerts = watchSnapshot(
    dataDir,
    // The time makes every look count: a limit can reset without anything else changing.
    async () => ({ host: await readHost(), display: await readSaved(), now: Date.now() }),
    ({ host, display }) => {
      // Unknown choices and numbers send nothing and forget nothing.
      if (display && (codex.scanned || !display.harnesses.codex)) void readLanguage(dataDir).then((locale) => alerts.check(host, display, locale));
    },
    (listener) => {
      const unsubscribe = [settings.subscribe(listener), codex.onChange(listener)];
      return () => {
        for (const stop of unsubscribe) stop();
      };
    },
  );
  server.handle(setLanguage, async ({ locale }) => {
    saveLanguage(dataDir, locale);
    return {};
  });

  const usageSource = (subscription: Subscription) => ({
    cacheTtlMs: 15_000,
    input: inputSchema,
    fetch: async (input: unknown) => {
      const { staleAfter } = await readDisplay();
      return report(subscription, await readHost(), input, STALE_AFTER_MS[staleAfter]);
    },
  });
  server.registerUsageSource({
    ...usageSource("claude"),
    id: "claude-quota",
    // Paseo's own source is "Claude", and both can be on.
    label: "Claude Quota",
    icon: "shared/claude.svg",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    discover: async (scope) => {
      if (scope.kind === "global") return listAccounts("claude", await readHost()).map(toUsageAccount);
      if (scope.provider !== "claude" || usesOtherCredentials(scope.env)) return [];
      const signedIn = await readSignedInAccount(scope.env);
      const accounts = listAccounts("claude", await readHost(scope.env));
      return accounts.filter(({ key }) => key === signedIn?.key).map(toUsageAccount);
    },
  });
  server.registerUsageSource({
    ...usageSource("chatgpt"),
    id: "chatgpt-quota",
    label: "ChatGPT Quota",
    icon: "shared/chatgpt.svg",
    providers: ["codex", "pi"],
    locatorEnvKeys: ["CODEX_HOME"],
    discover: async (scope) => {
      const accounts = listAccounts("chatgpt", await readHost());
      if (scope.kind === "global") return accounts.map(toUsageAccount);
      const [home] = codexHomes(null, { ...env, ...scope.env });
      const account = chatgptSessionAccount(scope, accounts, codex.currentAccount(home!));
      return account ? [toUsageAccount(account)] : [];
    },
  });

  server.handle(quotaWatch, (_input, { push }) =>
    watchSnapshot(
      dataDir,
      async () => {
        const { harnesses, showEmail } = await readDisplay();
        return readSnapshot({
          dataDir,
          paseoHome,
          env,
          codex,
          harnesses,
          showEmail,
          hostId: await readHostId(paseoHome),
          health: (harness) => (harness === "codex" && codex.failed ? "failed" : health.of(harness)),
          terminals: { ...terminals },
        });
      },
      (snapshot) => void push(snapshot),
      (listener) => {
        rechecks.add(listener);
        const unsubscribe = [settings.subscribe(listener), codex.onChange(listener), health.onChange(listener)];
        return () => {
          rechecks.delete(listener);
          for (const stop of unsubscribe) stop();
        };
      },
    ),
  );

  server.handle(recheck, async () => {
    for (const listener of rechecks) listener();
    const config = await readPaseoConfig(paseoHome);
    return config ? { commands: providerCommands(config) } : {};
  });

  server.handle(deleteReadings, async () => {
    const now = Date.now();
    await deleteSavedReadings(dataDir, now);
    await codex.ignore(now);
    return {};
  });

  return () => {
    stopped = true;
    unsubscribeSettings();
    stopAlerts();
    stopCodex?.();
  };
}
