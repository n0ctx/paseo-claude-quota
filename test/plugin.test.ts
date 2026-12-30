import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { formatCollected, formatDuration, formatPct, formatReset, formatRowValue, isStale, toneFor, type Language } from "../shared/format.ts";
import en from "../shared/locales/en.ts";
import { allReadings, onReadings, ownReading, watchReadings } from "../client/readings.ts";
import zhCN from "../shared/locales/zh-CN.ts";
import { providerCommands, readBuiltIn, readPaseoConfig } from "../server/claude.ts";
import { collectorLaunch } from "../server/launch.ts";
import { codexHomes, readReadings, readSnapshot } from "../server/snapshot.ts";
import { deleteSavedReadings, markHarnesses, pruneReadings, readDeletedAt, readSavedReadings } from "../server/store.ts";
import { chatgptSessionAccount, listAccounts, PRODUCTS, report, toReport, toUsageAccount } from "../server/usage.ts";
import { watchSnapshot } from "../server/watch.ts";
import { commandChanges, isLoaded, isolatedCommand, sharedCommand } from "../shared/launch-command.ts";
import { defaultDisplay, displaySettings, fallbackDisplay, STALE_AFTER_MS } from "../shared/settings.ts";
import { timeShare, type Reading } from "../shared/quota.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import type { HostReadings } from "../shared/view.ts";

const HOUR = 3_600_000;
/** Opens a session as Paseo would, and gives the wrap. */
const collectorWrap = (request: object, data: string, harnesses: typeof ALL, platform: NodeJS.Platform = "darwin") =>
  collectorLaunch({ provider: "claude", purpose: "interactive", env: {}, ...request }, data, harnesses, undefined, platform)?.wrap;
const REST = { hostId: undefined, health: () => "waiting" as const, terminals: {} };
const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const A = hashAccountKey("acct-a:org-a");
const B = hashAccountKey("acct-b:org-b");
function language(locale: string, messages: object): Language {
  return {
    locale,
    t: (key, values = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], messages);
      return String(text).replace(/{{(\w+)}}/g, (_match, name: string) => String(values[name]));
    },
  };
}
const english = language("en", en);
const ALL = { "claude-code": true, codex: true, pi: true };
const NO_CODEX = { readings: (): Reading[] => [] };
const temp = () => mkdtempSync(path.join(tmpdir(), "plugin-"));

function save(dataDir: string, key: string, fiveReset: number, sevenReset: number) {
  mkdirSync(path.join(dataDir, "accounts"), { recursive: true });
  const file = path.join(dataDir, "accounts", `${key}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      label: "saved@example.invalid",
      plan: "Claude Max",
      windows: {
        five_hour: { usedPct: 41, resetsAt: at(fiveReset), observedAt: at(-90) },
        seven_day: { usedPct: 17, resetsAt: at(sevenReset), observedAt: at(-5) },
      },
      unrecognizedAt: null,
    }),
  );
  return file;
}
function home(id: string) {
  const directory = temp();
  writeFileSync(
    path.join(directory, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: `acct-${id}`, organizationUuid: `org-${id}`, emailAddress: `${id}@example.invalid` } }),
  );
  return directory;
}

async function hostAt(dataDir: string, HOME: string, showEmail = true): Promise<HostReadings> {
  return { readings: await readReadings(dataDir, NO_CODEX, { HOME }), harnesses: ALL, showEmail };
}
const claudeAccounts = async (dataDir: string, HOME: string) => listAccounts("claude", await hostAt(dataDir, HOME), NOW);

test("a window past its reset shows no value, and its age no longer counts", async () => {
  const data = temp();
  save(data, A, -1, 600);
  const [account] = await claudeAccounts(data, home("a"));
  assert.deepEqual(account?.windows.map((w) => [w.id, w.usedPct, w.resetsAt]), [["five_hour", null, null], ["seven_day", 17, at(600)]]);
  assert.equal(account?.collectedAt, at(-5));
});

test("lists the signed-in account first, and others only while a window is open", async () => {
  const data = temp();
  const keys = async (HOME: string) => (await claudeAccounts(data, HOME)).map((account) => account.key);
  const [signedIn, signedOut] = [home("a"), temp()];
  save(data, B, 60, 600);
  assert.deepEqual(await keys(signedIn), [A, B]);
  assert.deepEqual(await keys(signedOut), [B]);
  save(data, B, -60, -1);
  assert.deepEqual(await keys(signedIn), [A]);
  assert.deepEqual(await keys(signedOut), []);
});

test("report: values, first run, stale, and warnings", async () => {
  const data = temp();
  save(data, A, 60, 600);
  const [account] = await claudeAccounts(data, home("a"));
  const made = toReport("claude", account!, HOUR, NOW);
  assert.equal(made.status, "available");
  if (made.status !== "available") return;
  // Paseo keeps pinned windows by ID, so these never change.
  assert.deepEqual(made.windows.map((w) => [w.id, w.label, w.usedPct, w.resetsAt]), [
    ["five_hour", "Session", 41, at(60)],
    ["weekly", "Weekly", 17, at(600)],
  ]);
  assert.equal(made.observedAt, at(-90));
  assert.deepEqual(made.details?.map((d) => [d.id, d.tone]), [["collected", "warning"]]);
  const warned = toReport("claude", { ...account!, formatChanged: true, limitReached: { at: at(-1), resetsAt: null } }, HOUR, NOW);
  assert.deepEqual(warned.status === "available" && warned.details?.map((d) => d.id), ["collected", "limit", "format"]);
  assert.deepEqual(toReport("claude", null, HOUR, NOW), {
    status: "unavailable",
    problem: { kind: "no_quota", detail: PRODUCTS.claude.noData },
  });
});

test("a report finds an account that is not the signed-in one", async () => {
  const data = temp();
  save(data, B, -60, -1);
  const host = await hostAt(data, home("a"));
  assert.equal(report("claude", host, { accountKey: B }, HOUR, NOW).status, "available");
  assert.equal(report("claude", host, { accountKey: A }, HOUR, NOW).status, "unavailable");
  assert.equal(report("chatgpt", host, { accountKey: B }, HOUR, NOW).status, "unavailable");
  assert.throws(() => report("claude", host, { accountKey: "../x" }, HOUR, NOW));
});

const chatgpt = (change: Partial<Reading>): Reading => ({
  subscription: "chatgpt", harness: "codex", key: A, label: "", plan: "ChatGPT Plus", completeAt: null, limitReached: null, formatChanged: false, signedIn: false,
  windows: [{ id: "codex:10080", durationSeconds: 604_800, scope: null, usedPct: 30, resetsAt: at(600), observedAt: at(-5), replaced: null }],
  ...change,
});

test("ChatGPT answers only for sessions that spend it", () => {
  const pi = chatgpt({ harness: "pi", key: null, plan: "ChatGPT Pro" });
  const accounts = listAccounts("chatgpt", { readings: [chatgpt({}), pi], harnesses: ALL, showEmail: true }, NOW);
  const spent = (provider: string, model: string | undefined, codexAccount: string | null) =>
    chatgptSessionAccount({ kind: "session", provider, model, env: {} }, accounts, codexAccount)?.harnesses;
  assert.deepEqual(spent("codex", undefined, A), ["codex"]);
  assert.equal(spent("codex", undefined, null), undefined);
  assert.equal(spent("codex", undefined, B), undefined);
  assert.deepEqual(spent("pi", "openai-codex/gpt-6-luna", A), ["pi"]);
  assert.equal(spent("pi", "kimi-coding/k3", A), undefined);
  const older = chatgpt({ harness: "pi", key: null, windows: [{ ...pi.windows[0]!, observedAt: at(-50) }] });
  const joined = listAccounts("chatgpt", { readings: [chatgpt({}), older], harnesses: ALL, showEmail: true }, NOW);
  assert.equal(joined.length, 1);
  const session = { kind: "session", provider: "pi", model: "openai-codex/gpt-6-luna", env: {} } as const;
  assert.equal(chatgptSessionAccount(session, joined, A)?.key, A, "also when Codex has the newer numbers");
  assert.equal(spent("claude", undefined, A), undefined);
  const usage = accounts.map(toUsageAccount);
  assert.deepEqual(usage.map(({ label }) => label).sort(), ["ChatGPT Plus", "ChatGPT Pro in Pi"]);
  assert.ok(usage.every(({ key }) => /^[0-9a-f]{64}$/.test(key)));
});

test("knows when a Claude command was edited but not loaded", async () => {
  const directory = temp();
  const providers = { claude: { command: ["claude", "--chrome"] }, alt: { extends: "claude" }, codex: { command: ["codex"] } };
  writeFileSync(path.join(directory, "config.json"), JSON.stringify({ agents: { providers } }));
  const saved = providerCommands((await readPaseoConfig(directory))!);
  const loaded = (commands: Record<string, string[]>, ids = ["claude", "alt"]) => isLoaded(ids, (id) => commands[id], saved);
  assert.equal(loaded({ claude: ["claude", "--chrome"] }), true, "an unrelated provider does not matter");
  assert.equal(loaded({ claude: ["claude"] }), false);
  assert.equal(loaded({}), false);
  assert.equal(loaded({ claude: ["claude", "--chrome"], alt: ["claude"] }), false);
  assert.equal(loaded({}, ["alt"]), false, "a provider without a command follows the main one");
  assert.equal(isLoaded(["claude"], () => undefined, {}), true);
});

test("detects whether the built-in source can still run", async () => {
  const active = async (config: unknown) => {
    const directory = temp();
    writeFileSync(path.join(directory, "config.json"), JSON.stringify(config));
    const { status, providers } = await readBuiltIn(directory, {});
    return [status, ...providers].join(" ");
  };
  const claude = (command?: string[]) => ({ agents: { providers: { claude: { enabled: true, command } } } });
  assert.equal(await active(claude()), "active claude");
  assert.equal(await active(claude(["claude", "--chrome"])), "active claude");
  assert.equal(await active(claude(["claude", "--setting-sources=user,project,local"])), "off");
  assert.equal(await active({ ...claude(), daemon: { usage: { enabled: false } } }), "usage-off claude");
  // Seen in Paseo 0.22.4: `paseo usage ls` lists the built-in source in exactly the "active" cases.
  const flagged = ["claude", "--setting-sources=user,project,local"];
  const alt = (provider: object, enabled = true) => ({
    agents: { providers: { claude: { enabled, command: flagged }, alt: { extends: "claude", ...provider } } },
  });
  assert.equal(await active(alt({ env: { CLAUDE_CONFIG_DIR: "/alt" } })), "off");
  assert.equal(await active(alt({ command: ["claude"] })), "active alt");
  assert.equal(await active(alt({ command: ["claude"], enabled: false })), "off");
  assert.equal(await active(alt({ command: ["claude"], env: { ANTHROPIC_API_KEY: "x" } })), "off");
  assert.equal(await active(alt({ command: ["my-claude-wrapper"] })), "off");
  assert.equal(await active(alt({ extends: "acp", command: ["x"] }, false)), "active");
});

test("wraps only sessions it can collect from", () => {
  const data = temp();
  const request = { provider: "claude", purpose: "interactive" } as const;
  const wrap = collectorWrap(request, data, ALL, "darwin");
  assert.equal(wrap?.[0], "/bin/sh");
  assert.ok(existsSync(wrap![4]!));
  const relay = readFileSync(wrap![4]!, "utf8");
  writeFileSync(wrap![4]!, "");
  collectorWrap(request, data, ALL, "darwin");
  assert.equal(readFileSync(wrap![4]!, "utf8"), relay, "a damaged relay is replaced");
  assert.equal(collectorWrap(request, data, { ...ALL, "claude-code": false }, "darwin"), undefined);
  const pi = collectorWrap({ ...request, provider: "pi" }, data, ALL, "darwin")!;
  assert.equal(pi[0], "/bin/sh");
  assert.match(readFileSync(pi[3]!, "utf8"), /codex\.rate_limits/);
  assert.equal(collectorWrap({ ...request, provider: "constructor" }, data, ALL, "darwin"), undefined);
  assert.equal(collectorWrap({ ...request, provider: "codex" }, data, ALL, "darwin"), undefined);
  assert.equal(collectorWrap({ ...request, purpose: "history" }, data, ALL, "darwin"), undefined);
  assert.equal(collectorWrap({ ...request, wrap: ["/bin/other"] }, data, ALL, "darwin"), undefined);
  assert.equal(collectorWrap(request, data, ALL, "win32"), undefined);
  const file = path.join(temp(), "file");
  writeFileSync(file, "");
  const failed: string[] = [];
  const opened = { ...request, env: {} };
  assert.equal(collectorLaunch(opened, path.join(file, "data"), ALL, (harness) => failed.push(harness), "darwin"), undefined);
  assert.deepEqual(failed, ["claude-code"]);
});

test("a Claude session starts without the relay when a file it needs has gone", () => {
  const data = path.join(temp(), "données 1");
  const wrap = collectorWrap({}, data, ALL)!;
  const run = (change: Record<number, string> = {}) => {
    const [program, ...args] = [...wrap.map((part, index) => change[index] ?? part), "/bin/sh", "-c", 'printf "%s|" "$ELECTRON_RUN_AS_NODE" "$@"; exit 7', "sh", "a b", "$HOME"];
    const { status, stdout } = spawnSync(program!, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: temp() } });
    return [status, stdout];
  };
  assert.deepEqual(run(), [7, "|a b|$HOME|"], "with the relay");
  assert.deepEqual(run({ 3: "/gone/node" }), [7, "|a b|$HOME|"]);
  rmSync(data, { recursive: true });
  assert.deepEqual(run(), [7, "|a b|$HOME|"]);
});

test("a refusal before any numbers is not reported as no data", () => {
  const refused = chatgpt({ windows: [], limitReached: { at: at(-5), resetsAt: null } });
  const [account] = listAccounts("chatgpt", { readings: [refused], harnesses: ALL, showEmail: true }, NOW);
  const made = toReport("chatgpt", account!, HOUR, NOW);
  assert.deepEqual(made.status === "available" && [made.observedAt, made.details?.map((d) => d.id)], [at(-5), ["collected", "limit"]]);
});

test("a limit on one model shows its own age", () => {
  const [main] = chatgpt({}).windows;
  const mini = { ...main!, id: "codex_mini:10080", scope: "Codex Mini", observedAt: at(-2880) };
  const [account] = listAccounts("chatgpt", { readings: [chatgpt({ windows: [main!, mini] })], harnesses: ALL, showEmail: true }, NOW);
  assert.equal(account?.collectedAt, at(-5));
  const made = toReport("chatgpt", account!, HOUR, NOW);
  assert.deepEqual(made.status === "available" && made.details?.map((d) => [d.id, d.tone]), [["collected", "default"], ["collected-codex_mini:10080", "warning"]]);
});

test("prunes readings older than 30 days by what they say, not by the file's date", async () => {
  const data = temp();
  const old = save(data, A, 1, 1);
  const recent = save(data, B, 1, 1);
  await pruneReadings(data, NOW + 29 * 86_400_000);
  assert.deepEqual([existsSync(old), existsSync(recent)], [true, true]);
  writeFileSync(old, readFileSync(old, "utf8").replaceAll('"observedAt":"2026-12', '"observedAt":"2026-10'));
  await pruneReadings(data, NOW);
  assert.deepEqual([existsSync(old), existsSync(recent)], [false, true]);
});

test("tells running sessions which harnesses are off", () => {
  const data = temp();
  markHarnesses(data, { ...ALL, pi: false, "claude-code": false });
  assert.deepEqual(readdirSync(data).sort(), ["off-claude-code", "off-pi"]);
  markHarnesses(data, { ...ALL, pi: false });
  assert.deepEqual(readdirSync(data), ["off-pi"]);
});

test("a disabled harness is not sent to other hosts", async () => {
  const data = temp();
  save(data, A, 60, 600);
  const read = async (harnesses: typeof ALL) =>
    (await readSnapshot({ dataDir: data, paseoHome: temp(), env: { HOME: home("a") }, codex: { readings: () => [chatgpt({})] }, harnesses, showEmail: true, ...REST })).readings.map((r) => r.harness);
  assert.deepEqual(await read(ALL), ["claude-code", "codex"]);
  assert.deepEqual(await read({ ...ALL, "claude-code": false }), ["codex"]);
  assert.deepEqual(await read({ ...ALL, codex: false }), ["claude-code"]);
});

test("follows every Codex home that Paseo uses", () => {
  const provider = (CODEX_HOME: string, extra = {}) => ({ env: { CODEX_HOME }, ...extra });
  const config = { agents: { providers: { codex: provider("/a"), work: provider("/b", { extends: "codex" }), claude: provider("/c") } } };
  assert.deepEqual(codexHomes(config, { HOME: "/home/x" }, "darwin"), ["/home/x/.codex", "/a", "/b"]);
  assert.deepEqual(codexHomes(null, { CODEX_HOME: "/set" }, "darwin"), ["/set"]);
});

test("settings from before harnesses keep their meaning", async () => {
  const migrate = async (values: unknown) => displaySettings.schema.parse(await displaySettings.migrate?.(values, 1));
  const before = { measure: "left", staleAfter: "3h", showEmail: false };
  const added = { pinned: { claude: null, chatgpt: null }, terminals: { "claude-code": false, pi: false } };
  assert.deepEqual(await migrate({ ...before, sidebarLimits: "five_hour" }), { ...before, ...added, alerts: defaultDisplay.alerts, sidebarLimits: "shortest", harnesses: ALL });
  // Saved by 0.0.3 and 0.0.4, which have the same version number.
  const { alerts: _alerts, ...latest } = defaultDisplay;
  assert.deepEqual(displaySettings.schema.parse(latest), defaultDisplay);
  const { alerts: _, pinned: _pinned, terminals: _terminals, ...older } = defaultDisplay;
  assert.deepEqual(displaySettings.schema.parse(older), defaultDisplay);
  assert.equal((await migrate({ ...before, sidebarLimits: "seven_day" })).sidebarLimits, "longest");
  assert.equal((await migrate({ ...before, sidebarLimits: "both" })).sidebarLimits, "both");
});

test("pushes the snapshot at once and again after a file changes", async () => {
  const data = temp();
  const pushed: Snapshot[] = [];
  const read = async () => ({ ...hostWith(), readings: await readSavedReadings(data) });
  const stop = watchSnapshot(data, read, (snapshot) => pushed.push(snapshot));
  await new Promise((resolve) => setTimeout(resolve, 200));
  save(data, A, 60, 600);
  await new Promise((resolve) => setTimeout(resolve, 900));
  stop();
  assert.deepEqual(pushed.map((snapshot) => snapshot.readings.length), [0, 1]);
});

test("follows the config directory set on Paseo's Claude provider", async () => {
  const paseoHome = temp();
  const config = { agents: { providers: { claude: { env: { CLAUDE_CONFIG_DIR: home("b") } } } } };
  writeFileSync(path.join(paseoHome, "config.json"), JSON.stringify(config));
  const snapshot = await readSnapshot({ dataDir: temp(), paseoHome, env: { HOME: home("a") }, codex: NO_CODEX, harnesses: ALL, showEmail: true, ...REST });
  assert.deepEqual(snapshot.readings.map((a) => a.key), [B]);
});

test("still pushes when the directory cannot be watched", async () => {
  const file = path.join(temp(), "file");
  writeFileSync(file, "");
  const pushed: Snapshot[] = [];
  const stop = watchSnapshot(file, async () => hostWith(), (s) => pushed.push(s));
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop();
  assert.equal(pushed.length, 1);
});

test("formats values for the sidebar", () => {
  const minutes = (count: number) => count * 60_000;
  assert.deepEqual([12, 60, 118, 1440, 5000].map((m) => formatDuration(minutes(m), english)), ["12m", "1h", "1h 58m", "1d", "3d 11h"]);
  assert.deepEqual([null, 0, 40.6].map((pct) => formatPct(pct)), ["—", "0%", "41%"]);
  assert.deepEqual([99.6, 100].map((pct) => [formatPct(pct), formatPct(pct, "left")]), [["99%", "1%"], ["100%", "0%"]]);
  assert.deepEqual([69, 70, 90, 91].map(toneFor), ["ok", "warning", "warning", "danger"]);
  assert.match(formatReset(at(118), NOW, english), /^Resets in 1h 58m · /);
  assert.match(formatReset(at(3 * 1440), NOW, english), / · Mon /);
  assert.match(formatReset(at(6.9 * 1440), NOW, english), / · (Dec 31|Jan 1) /);
  assert.match(formatReset(null, NOW, english), /^Reset\./);
  assert.equal(formatCollected(at(-0.5), NOW, english), "Collected just now");
  assert.equal(formatCollected(at(-18), NOW, english), "Collected 18m ago");
});

test("contains no credential access and no network calls", () => {
  const root = path.join(import.meta.dirname, "..");
  const files = ["client", "server", "shared"].flatMap((d) => readdirSync(path.join(root, d), { recursive: true, encoding: "utf8" }).filter((f) => path.extname(f)).map((f) => path.join(root, d, f)));
  for (const file of [...files, path.join(root, "index.server.ts"), path.join(root, "index.client.tsx")]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\bfetch\(|find-generic-password|\.credentials\.json|api\/oauth|node:https?|node:net/, file);
  }
});

/** Paths and placeholders of every message, so a missing or misspelled translation fails. */
function outline(messages: object, prefix = ""): string[] {
  return Object.entries(messages).flatMap(([key, value]) =>
    typeof value === "string"
      ? [`${prefix}${key}: ${(value.match(/{{\w+}}/g) ?? []).sort().join()}`]
      : outline(value, `${prefix}${key}.`),
  );
}

test("translates every message", () => {
  assert.deepEqual(outline(zhCN).sort(), outline(en).sort());
  assert.equal(formatCollected(at(-118), NOW, language("zh-CN", zhCN)), "1 小时 58 分钟前采集");
});

test("shows what is left without losing a percent to rounding", () => {
  for (const used of [0, 0.4, 40.5, 41, 99.6, 100]) {
    assert.equal(parseInt(formatPct(used, "used")) + parseInt(formatPct(used, "left")), 100);
  }
  assert.equal(formatPct(104, "left"), "0%");
  assert.equal(formatPct(null, "left"), "—");
});

test("marks readings as old after the chosen time", () => {
  assert.equal(isStale(at(-61), NOW, STALE_AFTER_MS[defaultDisplay.staleAfter]), true);
  assert.equal(isStale(at(-61), NOW, STALE_AFTER_MS["3h"]), false);
  assert.equal(isStale(null, NOW, STALE_AFTER_MS["30m"]), false);
});

test("turns the built-in source off without dropping a custom command", () => {
  const flag = "--setting-sources=user,project,local";
  assert.deepEqual(isolatedCommand(undefined), ["claude", flag]);
  assert.deepEqual(isolatedCommand([]), ["claude", flag]);
  assert.deepEqual(isolatedCommand(["/opt/claude", "--verbose"]), ["/opt/claude", "--verbose", flag]);
  assert.deepEqual(isolatedCommand(["claude", "--", "x"]), ["claude", flag, "--", "x"]);
  assert.deepEqual(isolatedCommand(["claude", "--setting-sources", "user"]), ["claude", "--setting-sources", "user"]);
});

test("hides the email in the Usage card when asked", async () => {
  const labels = listAccounts("claude", await hostAt(temp(), home("a"), false)).map(toUsageAccount);
  assert.deepEqual(labels.map((account) => account.label), ["Claude"]);
  assert.equal(fallbackDisplay.showEmail, false);
});

test("deletes saved readings and nothing else", async () => {
  const data = temp();
  save(data, A, 60, 600);
  save(data, B, 60, 600);
  writeFileSync(path.join(data, "relay-abc.mjs"), "");
  writeFileSync(path.join(data, "accounts", `${A}.json.123.tmp`), "{}");
  writeFileSync(path.join(data, "accounts", "chatgpt.pi.unknown.json"), "{}");
  writeFileSync(path.join(data, "accounts", "mine.json"), "{}");
  assert.equal(await readDeletedAt(data), 0);
  await deleteSavedReadings(data, NOW);
  assert.deepEqual(readdirSync(path.join(data, "accounts")), ["mine.json"]);
  assert.equal(existsSync(path.join(data, "relay-abc.mjs")), true);
  assert.equal(await readDeletedAt(data), NOW, "Codex readings up to now stay hidden after a restart");
  await deleteSavedReadings(temp());
});

const hostWith = (): Snapshot => ({
  readings: [],
  harnesses: ALL,
  builtIn: { status: "off", providers: [], restorable: [] },
  wraps: true,
  showEmail: true,
});

type Client = Parameters<typeof watchReadings>[0];
/** A Paseo client whose subscriptions the test drives. */
function fakeClient(ready = Promise.resolve()) {
  const calls: { push(snapshot: Snapshot): void; close(): void; released: boolean }[] = [];
  const subscribe = (_contract: unknown, _input: unknown, push: (s: Snapshot) => void, options: { onClosed(): void }) => {
    const call = { push, close: () => options.onClosed(), released: false };
    calls.push(call);
    return Object.assign(() => void (call.released = true), { ready });
  };
  return { calls, client: { subscribe } as unknown as Client };
}

test("copies of the client share readings until their host goes away", async () => {
  // A query gives a second evaluation, as Paseo does per host.
  const other = (await import(`../client/readings.ts?${"second"}`)) as typeof import("../client/readings.ts");
  const [a, b] = [fakeClient(), fakeClient()];
  let changes = 0;
  const unlisten = onReadings(() => changes++);
  const stopA = watchReadings(a.client);
  const stopB = other.watchReadings(b.client);
  const [mine, theirs] = [hostWith(), hostWith()];
  a.calls[0]?.push(mine);
  b.calls[0]?.push(theirs);
  assert.deepEqual(allReadings(), [mine, theirs]);
  assert.equal(ownReading(), mine);
  assert.equal(other.ownReading(), theirs);
  stopB();
  assert.equal(b.calls[0]?.released, true);
  assert.deepEqual(allReadings(), [mine]);
  assert.equal(changes, 3);
  unlisten();
  stopA();
  assert.deepEqual(allReadings(), []);
});

test("subscribes again after a failure, but not after it stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closed = fakeClient();
  const stop = watchReadings(closed.client);
  closed.calls[0]?.close();
  t.mock.timers.tick(30_000);
  assert.equal(closed.calls.length, 2);
  closed.calls[1]?.close();
  stop();
  t.mock.timers.tick(60_000);
  assert.equal(closed.calls.length, 2);

  const refused = fakeClient(Promise.reject(new Error("offline")));
  const stopRefused = watchReadings(refused.client);
  refused.calls[0]?.close();
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  assert.equal(refused.calls.length, 2);
  stopRefused();
});

test("the marker on a file from an older version is worked out from the clock, never from where it was", async () => {
  const data = temp();
  const file = save(data, A, 150, 600);
  const before = readFileSync(file, "utf8");
  const HOME = home("a");
  const marker = async (now: number) => {
    const [account] = listAccounts("claude", await hostAt(data, HOME), now);
    return timeShare(account!.windows.find((w) => w.id === "seven_day")!, now, HOUR);
  };
  const exact = (now: number) => 100 * (1 - (Date.parse(at(600)) - now) / (168 * HOUR));
  // Read 5 minutes ago. However often it is drawn, each place follows from that moment alone.
  for (const now of [NOW, NOW + 60_000, NOW + 30 * 60_000, NOW]) assert.ok(Math.abs((await marker(now))! - exact(now)) < 1e-9);
  assert.ok(Math.abs((await marker(NOW + 5 * HOUR))! - exact(NOW + 55 * 60_000)) < 1e-9, "stops an hour after the reading");
  assert.equal(readFileSync(file, "utf8"), before, "drawing stores nothing");
});
