import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { formatCollected, formatDuration, formatPct, formatReset, isStale, toneFor, type Language } from "../client/format.ts";
import en from "../client/locales/en.ts";
import zhCN from "../client/locales/zh-CN.ts";
import { deleteAccounts, listAccounts, pruneAccounts, readAccount, readBuiltIn, readSnapshot } from "../server/accounts.ts";
import { relayWrap } from "../server/launch.ts";
import { discover, NO_DATA_YET, toReport } from "../server/usage.ts";
import { watchSnapshot } from "../server/watch.ts";
import { isolatedCommand } from "../shared/launch-command.ts";
import { defaultDisplay, fallbackDisplay, STALE_AFTER_MS } from "../shared/settings.ts";
import type { Snapshot } from "../shared/snapshot.ts";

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
    { id: "five_hour", usedPct: null, resetsAt: null },
    { id: "seven_day", usedPct: 17, resetsAt: at(600) },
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
  const report = toReport(account, false, HOUR, NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((w) => [w.id, w.usedPct, w.resetsAt]), [
    ["five_hour", 41, at(60)],
    ["weekly", 17, at(600)],
  ]);
  assert.equal(report.observedAt, at(-90));
  assert.deepEqual(report.details?.map((d) => [d.id, d.tone]), [["collected", "warning"]]);
  const warned = toReport({ ...account, formatChanged: true }, true, HOUR, NOW);
  assert.deepEqual(warned.status === "available" && warned.details?.map((d) => d.id), ["collected", "format", "built-in"]);
  assert.deepEqual(toReport(null, false, HOUR, NOW), {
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
  const read = async () => ({ accounts: await listAccounts(data, null, NOW), builtIn: { status: "off" as const, providers: [] }, collects: true });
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
  const snapshot = await readSnapshot({ dataDir: temp(), paseoHome, env: { HOME: home("a") } });
  assert.deepEqual(snapshot.accounts.map((a) => a.key), [B]);
});

test("still pushes when the directory cannot be watched", async () => {
  const file = path.join(temp(), "file");
  writeFileSync(file, "");
  const pushed: Snapshot[] = [];
  const stop = watchSnapshot(file, async () => ({ accounts: [], builtIn: { status: "off" as const, providers: [] }, collects: true }), (s) => pushed.push(s));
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
