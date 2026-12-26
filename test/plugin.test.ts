import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { formatCollected, formatDuration, formatPct, formatReset, formatRowValue, isStale, toneFor, type Language } from "../client/format.ts";
import en from "../client/locales/en.ts";
import { withNewest } from "../client/newest.ts";
import { allReadings, onReadings, ownReading, watchReadings } from "../client/readings.ts";
import zhCN from "../client/locales/zh-CN.ts";
import { deleteAccounts, listAccounts, pruneAccounts, readAccount, readBuiltIn, readSnapshot } from "../server/accounts.ts";
import { relayWrap } from "../server/launch.ts";
import { discover, NO_DATA_YET, toReport } from "../server/usage.ts";
import { watchSnapshot } from "../server/watch.ts";
import { commandChanges, isolatedCommand, sharedCommand } from "../shared/launch-command.ts";
import { defaultDisplay, fallbackDisplay, STALE_AFTER_MS } from "../shared/settings.ts";
import { collectedAt, type AccountQuota, type Snapshot } from "../shared/snapshot.ts";

const HOUR = 3_600_000;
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

test("a window past its reset shows no value, and its age no longer counts", async () => {
  const data = temp();
  save(data, A, -1, 600);
  const account = await readAccount(data, A, NOW);
  assert.deepEqual(account?.windows, [
    { id: "five_hour", usedPct: null, resetsAt: null, observedAt: at(-90) },
    { id: "seven_day", usedPct: 17, resetsAt: at(600), observedAt: at(-5) },
  ]);
  assert.equal(account?.collectedAt, at(-5));
});

test("lists the signed-in account first, and others only while a window is open", async () => {
  const data = temp();
  save(data, B, 60, 600);
  const signedIn = { key: A, label: "a" };
  assert.deepEqual((await listAccounts(data, signedIn, NOW)).map((a) => a.key), [A, B]);
  save(data, B, -60, -1);
  assert.deepEqual((await listAccounts(data, signedIn, NOW)).map((a) => a.key), [A]);
  assert.deepEqual(await listAccounts(data, null, NOW), []);
  save(data, B, 60, 600);
  assert.deepEqual((await listAccounts(data, signedIn, NOW)).map((a) => a.signedIn), [true, false]);
  assert.deepEqual((await listAccounts(data, null, NOW)).map((a) => a.signedIn), [false]);
});

test("report: values, first run, stale, and warnings", async () => {
  const data = temp();
  save(data, A, 60, 600);
  const account = (await readAccount(data, A, NOW))!;
  const report = toReport(account, HOUR, NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((w) => [w.id, w.usedPct, w.resetsAt]), [
    ["five_hour", 41, at(60)],
    ["weekly", 17, at(600)],
  ]);
  assert.equal(report.observedAt, at(-90));
  assert.deepEqual(report.details?.map((d) => [d.id, d.tone]), [["collected", "warning"]]);
  const warned = toReport({ ...account, formatChanged: true }, HOUR, NOW);
  assert.deepEqual(warned.status === "available" && warned.details?.map((d) => d.id), ["collected", "format"]);
  assert.deepEqual(toReport(null, HOUR, NOW), {
    status: "unavailable",
    problem: { kind: "no_quota", detail: NO_DATA_YET },
  });
});

test("discovery: global, session, and sessions on other credentials", async () => {
  const data = temp();
  const HOME = home("a");
  const session = (provider: string, env: Record<string, string>) =>
    discover({ kind: "session", provider, env }, data);
  assert.deepEqual((await discover({ kind: "global" }, data, { HOME })).map((a) => a.key), [A]);
  assert.deepEqual(await discover({ kind: "global" }, data, { HOME: temp() }), []);
  assert.deepEqual((await session("claude", { HOME, CLAUDE_CONFIG_DIR: home("b") })).map((a) => a.key), [B]);
  assert.deepEqual(await session("codex", { HOME }), []);
  assert.deepEqual(await session("claude", { HOME, CLAUDE_CODE_OAUTH_TOKEN: "x" }), []);
  assert.deepEqual(await session("claude", { HOME, ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }), []);
  assert.deepEqual(await session("claude", { HOME, CLAUDE_CODE_USE_BEDROCK: "1" }), []);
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
  const wrap = relayWrap(request, data, "darwin");
  assert.equal(wrap?.[0], "/usr/bin/env");
  assert.ok(existsSync(wrap![3]!));
  const relay = readFileSync(wrap![3]!, "utf8");
  writeFileSync(wrap![3]!, "");
  relayWrap(request, data, "darwin");
  assert.equal(readFileSync(wrap![3]!, "utf8"), relay, "a damaged relay is replaced");
  assert.equal(relayWrap({ ...request, provider: "codex" }, data, "darwin"), undefined);
  assert.equal(relayWrap({ ...request, purpose: "history" }, data, "darwin"), undefined);
  assert.equal(relayWrap({ ...request, wrap: ["/bin/other"] }, data, "darwin"), undefined);
  assert.equal(relayWrap(request, data, "win32"), undefined);
  const file = path.join(temp(), "file");
  writeFileSync(file, "");
  assert.equal(relayWrap(request, path.join(file, "data"), "darwin"), undefined);
});

test("prunes accounts without a reading for 30 days", async () => {
  const data = temp();
  const old = save(data, A, 1, 1);
  const recent = save(data, B, 1, 1);
  utimesSync(old, new Date(NOW - 31 * 86_400_000), new Date(NOW - 31 * 86_400_000));
  utimesSync(recent, new Date(NOW), new Date(NOW));
  await pruneAccounts(data, NOW);
  assert.deepEqual([existsSync(old), existsSync(recent)], [false, true]);
});

test("pushes the snapshot at once and again after a file changes", async () => {
  const data = temp();
  const pushed: Snapshot[] = [];
  const read = async () => ({ accounts: await listAccounts(data, null, NOW), builtIn: { status: "off" as const, providers: [], restorable: [] }, collects: true, showEmail: true });
  const stop = watchSnapshot(data, read, (snapshot) => pushed.push(snapshot));
  await new Promise((resolve) => setTimeout(resolve, 200));
  save(data, A, 60, 600);
  await new Promise((resolve) => setTimeout(resolve, 900));
  stop();
  assert.deepEqual(pushed.map((snapshot) => snapshot.accounts.length), [0, 1]);
});

test("follows the config directory set on Paseo's Claude provider", async () => {
  const paseoHome = temp();
  const config = { agents: { providers: { claude: { env: { CLAUDE_CONFIG_DIR: home("b") } } } } };
  writeFileSync(path.join(paseoHome, "config.json"), JSON.stringify(config));
  const snapshot = await readSnapshot({ dataDir: temp(), paseoHome, env: { HOME: home("a") }, showEmail: true });
  assert.deepEqual(snapshot.accounts.map((a) => a.key), [B]);
});

test("still pushes when the directory cannot be watched", async () => {
  const file = path.join(temp(), "file");
  writeFileSync(file, "");
  const pushed: Snapshot[] = [];
  const stop = watchSnapshot(file, async () => ({ accounts: [], builtIn: { status: "off" as const, providers: [], restorable: [] }, collects: true, showEmail: true }), (s) => pushed.push(s));
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop();
  assert.equal(pushed.length, 1);
});

test("formats values for the sidebar", () => {
  const minutes = (count: number) => count * 60_000;
  assert.deepEqual([12, 60, 118, 1440, 5000].map((m) => formatDuration(minutes(m), english)), ["12m", "1h", "1h 58m", "1d", "3d 11h"]);
  assert.deepEqual([null, 0, 40.6].map((pct) => formatPct(pct)), ["—", "0%", "41%"]);
  assert.deepEqual([69, 70, 90, 91].map(toneFor), ["ok", "warning", "warning", "danger"]);
  assert.match(formatReset(at(118), NOW, english), /^Resets in 1h 58m · /);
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
  const labels = await discover({ kind: "global" }, temp(), { HOME: home("a") }, false);
  assert.deepEqual(labels.map((account) => account.label), ["Claude"]);
  assert.equal(fallbackDisplay.showEmail, false);
});

test("deletes saved readings and nothing else", async () => {
  const data = temp();
  save(data, A, 60, 600);
  save(data, B, 60, 600);
  writeFileSync(path.join(data, "relay-abc.mjs"), "");
  writeFileSync(path.join(data, "accounts", `${A}.json.123.tmp`), "{}");
  await deleteAccounts(data);
  assert.deepEqual(readdirSync(path.join(data, "accounts")), []);
  assert.equal(existsSync(path.join(data, "relay-abc.mjs")), true);
  await deleteAccounts(temp());
});

function hostWith(...accounts: Partial<AccountQuota>[]): Snapshot {
  const base = { key: A, label: "a", plan: null, windows: [], collectedAt: null, formatChanged: false, signedIn: true };
  return {
    accounts: accounts.map((account) => ({ ...base, ...account, collectedAt: collectedAt(account.windows ?? []) })),
    builtIn: { status: "off", providers: [], restorable: [] },
    collects: true,
    showEmail: true,
  };
}
const five = (usedPct: number | null, observedAt: string) =>
  ({ id: "five_hour", usedPct, resetsAt: usedPct === null ? null : at(60), observedAt }) as const;
const seven = (usedPct: number, observedAt: string) =>
  ({ id: "seven_day", usedPct, resetsAt: at(600), observedAt }) as const;

test("shows the newest reading of each limit across any number of hosts", () => {
  const own = hostWith({ label: "own", windows: [five(10, at(-300)), seven(5, at(-3))] });
  const second = hostWith({ label: "second", plan: "Claude Max", windows: [five(40, at(-2)), seven(4, at(-200))] });
  const third = hostWith({ windows: [five(30, at(-20))] });
  const fourth = hostWith({ key: B, windows: [five(99, at(0))] });
  const [account, ...rest] = withNewest(own, [third, own, second, fourth]).accounts;
  assert.deepEqual(rest, []);
  assert.deepEqual(account?.windows, [five(40, at(-2)), seven(5, at(-3))]);
  assert.equal(account?.collectedAt, at(-3));
  assert.equal(account?.label, "own");
  assert.equal(account?.plan, "Claude Max");
  assert.deepEqual(withNewest(second, [own, second, third]).accounts[0]?.windows, account?.windows);
});

test("a host without a reading uses another host's, and alone keeps its own", () => {
  const own = hostWith({});
  assert.deepEqual(withNewest(own, [own, hostWith({ windows: [five(40, at(-2))] })]).accounts[0]?.windows, [five(40, at(-2))]);
  assert.deepEqual(withNewest(own, [own]), { ...own, borrowed: false });
});

test("warns about a changed format only when that host's numbers are shown", () => {
  const broken = hostWith({ windows: [five(10, at(-300))], formatChanged: true });
  const healthy = hostWith({ windows: [five(40, at(-2))] });
  const merged = (own: Snapshot) => withNewest(own, [broken, healthy]).accounts[0]?.formatChanged;
  assert.equal(merged(healthy), false);
  assert.equal(merged(broken), false);
  assert.equal(withNewest(broken, [broken]).accounts[0]?.formatChanged, true);
  assert.equal(withNewest(hostWith({}), [broken]).accounts[0]?.formatChanged, true);
});

test("a later reset on one host replaces an older open window on another", () => {
  const own = hostWith({ windows: [five(90, at(-200))] });
  const reset = hostWith({ windows: [five(null, at(-100))] });
  const [account] = withNewest(own, [own, reset]).accounts;
  assert.equal(account?.windows[0]?.usedPct, null);
  assert.equal(account?.collectedAt, at(-100));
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
  const [mine, theirs] = [hostWith({}), hostWith({ key: B })];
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

test("a host without a Claude login shows accounts from other hosts", () => {
  const own = hostWith();
  const older = hostWith({ label: "older", windows: [five(10, at(-60))] });
  const newer = hostWith({ label: "older", windows: [five(20, at(-30))] });
  const other = hostWith({ key: B, label: "b", windows: [five(70, at(-1))], signedIn: true });
  const empty = hostWith({ key: hashAccountKey("c"), windows: [] });
  const view = withNewest(own, [older, own, newer, other, empty]);
  assert.equal(view.borrowed, true);
  assert.deepEqual(view.accounts.map(({ key, windows, signedIn }) => [key, windows[0]?.usedPct, signedIn]), [[B, 70, true], [A, 20, true]]);
  assert.equal(withNewest(own, [own]).borrowed, false);
  // Signed out here, with its own last reading still open: the account appears once.
  const signedOut = hostWith({ signedIn: false, windows: [five(30, at(-10))] });
  assert.deepEqual(withNewest(signedOut, [signedOut, older]).accounts.map(({ key }) => key), [A]);
  assert.equal(withNewest(signedOut, [signedOut, older]).accounts[0]?.windows[0]?.usedPct, 30);
  // A host with its own login never takes on another account.
  assert.deepEqual(withNewest(older, [older, other]).accounts.map(({ key }) => key), [A]);
});

test("an email hidden on any host with the account stays hidden elsewhere", () => {
  const shown = hostWith({ label: "a", windows: [five(10, at(-60))] });
  const hidden = { ...hostWith({ label: "a", windows: [five(20, at(-30))] }), showEmail: false };
  for (const others of [[shown, hidden], [hidden, shown], [hidden], [hidden, shown, shown]]) {
    assert.equal(withNewest(hostWith(), others).accounts[0]?.label, "");
  }
  assert.equal(withNewest(hostWith(), [shown, shown]).accounts[0]?.label, "a");
  // Also when the hiding host has no reading yet, or has signed out.
  const silent = { ...hostWith({ label: "a" }), showEmail: false };
  const signedOut = { ...hostWith({ label: "a", windows: [five(20, at(-30))], signedIn: false }), showEmail: false };
  assert.equal(withNewest(hostWith(), [shown, silent]).accounts[0]?.label, "");
  assert.equal(withNewest(hostWith(), [signedOut, shown]).accounts[0]?.label, "");
});

test("sends the snapshot again when a setting changes", async () => {
  let showEmail = true;
  let changed = () => {};
  let ignored = false;
  const pushed: boolean[] = [];
  const stop = watchSnapshot(
    temp(),
    async () => ({ ...hostWith(), showEmail }),
    (snapshot) => pushed.push(snapshot.showEmail),
    (listener) => {
      changed = listener;
      return () => void (ignored = true);
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  showEmail = false;
  changed();
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop();
  assert.deepEqual(pushed, [true, false]);
  assert.equal(ignored, true);
});

test("the sidebar counts down to the reset once a limit is used up", () => {
  const row = (usedPct: number | null, resetsAt: string | null, measure: "used" | "left" = "used") =>
    formatRowValue(usedPct, resetsAt, NOW, measure);
  assert.equal(row(100, at(80)), "1h 20m");
  assert.equal(row(100, at(5000), "left"), "3d 11h");
  assert.equal(row(99.6, at(80)), "100%");
  assert.equal(row(41, at(80), "left"), "59%");
  assert.equal(row(100, at(-1)), "100%");
  assert.equal(row(null, null), "—");
});

test("a slow check never overwrites a newer one", async () => {
  let changed = () => {};
  let showEmail = true;
  let reads = 0;
  const pushed: boolean[] = [];
  const stop = watchSnapshot(
    temp(),
    async () => {
      const seen = showEmail;
      await new Promise((resolve) => setTimeout(resolve, reads++ === 0 ? 80 : 0));
      return { ...hostWith(), showEmail: seen };
    },
    (snapshot) => pushed.push(snapshot.showEmail),
    (listener) => {
      changed = listener;
      return () => {};
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  showEmail = false;
  changed();
  await new Promise((resolve) => setTimeout(resolve, 150));
  stop();
  assert.deepEqual(pushed, [true, false]);
});

test("the built-in source can be turned on again exactly as it was", () => {
  for (const command of [["claude"], ["/opt/claude", "--verbose"], ["claude", "--", "x"]]) {
    assert.deepEqual(sharedCommand(isolatedCommand(command)), command);
  }
  // A flag the user wrote stays.
  assert.equal(sharedCommand(["claude", "--setting-sources", "user"]), null);
  assert.equal(sharedCommand(["claude", "--", "--setting-sources=user,project,local"]), null);
  assert.equal(sharedCommand(undefined), null);
});

test("offers to turn the built-in source on only where that would work", async () => {
  const flagged = ["claude", "--setting-sources=user,project,local"];
  const restorable = async (providers: object) => {
    const directory = temp();
    writeFileSync(path.join(directory, "config.json"), JSON.stringify({ agents: { providers } }));
    return (await readBuiltIn(directory, {})).restorable;
  };
  assert.deepEqual(await restorable({ claude: { command: flagged } }), ["claude"]);
  assert.deepEqual(await restorable({ claude: { command: flagged }, alt: { extends: "claude", command: flagged } }), ["claude", "alt"]);
  assert.deepEqual(await restorable({ claude: { command: [...flagged, "--bare"] } }), []);
  assert.deepEqual(await restorable({ claude: { command: flagged, env: { ANTHROPIC_API_KEY: "x" } } }), []);
  assert.deepEqual(await restorable({ claude: { command: ["claude"] } }), []);
});

test("switching the built-in source off and on leaves every provider as it was", () => {
  const flag = "--setting-sources=user,project,local";
  const commands: Record<string, string[] | undefined> = { claude: ["/opt/a"], own: ["/opt/b", "--x"], inherits: undefined };
  const ids = Object.keys(commands);
  const off = commandChanges(false, ids, (id) => commands[id]);
  assert.deepEqual(off, { claude: { command: ["/opt/a", flag] }, own: { command: ["/opt/b", "--x", flag] } });
  const saved = new Map(Object.entries(off));
  const on = commandChanges(true, [...saved.keys()], (id) => saved.get(id)?.command);
  assert.deepEqual(on, { claude: { command: ["/opt/a"] }, own: { command: ["/opt/b", "--x"] } });
  // Alone, an inheriting provider needs its own command.
  assert.deepEqual(commandChanges(false, ["inherits"], (id) => commands[id]), { inherits: { command: ["/opt/a", flag] } });
});
