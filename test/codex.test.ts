import assert from "node:assert/strict";
import { appendFileSync, chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { modelProviders } from "../server/codex-config.ts";
import { CodexQuota, watchCodex } from "../server/codex.ts";
import { combine } from "../shared/quota.ts";

const START = Date.now() - 3_600_000;
const at = (second: number) => new Date(START + second * 1000).toISOString();
const RESET = Math.floor(START / 1000) + 5 * 86_400;
const key = (account: string, user = "u") => hashAccountKey(`${account}:${user}`);

const line = (second: number, type: string, payload: object) => `${JSON.stringify({ timestamp: at(second), type, payload })}\n`;
const meta = (second: number, change: object = {}) =>
  line(second, "session_meta", { id: "own", timestamp: at(second), model_provider: "openai", creator_account_id: "a", creator_user_id: "u", ...change });
const slot = (used_percent: number, resets_at = RESET, window_minutes = 10_080) => ({ used_percent, window_minutes, resets_at });
const WEEK = 7 * 86_400;
/** A weekly limit whose period began this many seconds after the test's start. */
const since = (second: number, used_percent: number) => slot(used_percent, Math.floor(START / 1000) + second + WEEK);
const count = (second: number, primary: object | null, change: object = {}) =>
  line(second, "event_msg", { type: "token_count", info: null, rate_limits: { limit_id: "codex", primary, secondary: null, plan_type: "plus", ...change } });
const refused = (second: number) => line(second, "event_msg", { type: "task_complete", error: { message: "private", codex_error_info: "usage_limit_exceeded" } });

function setup() {
  const home = mkdtempSync(path.join(tmpdir(), "codex-"));
  const directory = path.join(home, "sessions", "2026", "12", "25");
  mkdirSync(directory, { recursive: true });
  const file = (name: string) => path.join(directory, `rollout-${name}.jsonl`);
  return { home, file, write: (name: string, ...lines: string[]) => writeFileSync(file(name), lines.join("")) };
}
async function read(home: string, quota = new CodexQuota()) {
  await quota.scan([home]);
  return quota.readings();
}
const used = async (home: string) =>
  Object.fromEntries((await read(home)).map((r) => [r.key, r.windows.map((w) => w.usedPct)]));

test("reads account, plan, limits and resets", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(20)), count(2, slot(31.5), { secondary: slot(4, RESET, 300), plan_type: "prolite" }));
  const [reading, ...rest] = await read(s.home);
  assert.equal(rest.length, 0);
  assert.deepEqual([reading?.key, reading?.plan, reading?.subscription, reading?.harness], [key("a"), "ChatGPT Pro Lite", "chatgpt", "codex"]);
  assert.deepEqual(reading?.windows.map((w) => [w.id, w.durationSeconds, w.scope, w.usedPct, w.resetsAt, w.observedAt]), [
    ["codex:10080", 604_800, null, 31.5, new Date(RESET * 1000).toISOString(), at(2)],
    ["codex:300", 18_000, null, 4, new Date(RESET * 1000).toISOString(), at(2)],
  ]);
});

test("two people in one workspace are two accounts", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(20)));
  s.write("b", meta(2, { creator_user_id: "v" }), count(3, slot(70)));
  assert.deepEqual(await used(s.home), { [key("a")]: [20], [key("a", "v")]: [70] });
});

test("null means not reported, and a refusal keeps the last number", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(98)), count(2, null, { limit_id: "premium", plan_type: null }), refused(3));
  const [reading] = await read(s.home);
  assert.deepEqual(reading?.windows.map((w) => w.usedPct), [98]);
  assert.deepEqual([reading?.plan, reading?.limitReached, reading?.formatChanged], ["ChatGPT Plus", { at: at(3), resetsAt: null }, false]);
});

test("an old number written again does not replace a newer one, but a real drop does", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(40)), count(20, slot(40, RESET + 1)));
  s.write("b", meta(2), count(10, slot(60)));
  assert.deepEqual(await used(s.home), { [key("a")]: [60] });
  s.write("c", meta(2), count(5, slot(50)), count(30, slot(3)));
  assert.deepEqual(await used(s.home), { [key("a")]: [3] });
});

test("a session that writes its old number again does not hide what Pi or another session saw since", async () => {
  for (const began of [600, -WEEK + 100]) {
    const s = setup();
    // The week that is over ends early, or on time.
    const [old, fresh] = began === 600 ? [slot(14), since(600, 3)] : [since(300 - WEEK, 14), since(320, 3)];
    s.write("a", meta(0), count(1, old), count(1700, old));
    const [codex] = await read(s.home);
    const window = { ...codex!.windows[0]!, usedPct: 3, resetsAt: new Date(fresh.resets_at * 1000).toISOString(), observedAt: at(1200), since: undefined };
    const pi = { ...codex!, harness: "pi" as const, key: null, windows: [window] };
    assert.deepEqual(combine("a", [codex!, pi], START + 1_800_000).windows.map((w) => w.usedPct), [3]);
    s.write("b", meta(1100), count(1200, fresh));
    assert.deepEqual(await used(s.home), { [key("a")]: [3] }, "Codex alone");
  }
});

test("numbers from an earlier period do not come back when a session writes them again", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(95, RESET - 86_400)), count(20, slot(95, RESET - 86_400)));
  s.write("b", meta(2), count(10, since(5, 3)));
  assert.deepEqual(await used(s.home), { [key("a")]: [3] });
});

test("an old session found late does not undo a newer refusal or format", async () => {
  const s = setup();
  const quota = new CodexQuota();
  s.write("a", meta(0), count(5, slot(98)), refused(10), count(11, { percent: 1 }));
  await read(s.home, quota);
  s.write("b", meta(0), refused(2), count(3, slot(50)));
  const [reading] = await read(s.home, quota);
  assert.deepEqual([reading?.limitReached?.at, reading?.formatChanged, reading?.windows[0]?.usedPct], [at(10), true, 98]);
});

test("a limit the plan no longer has goes once it has reset, and a used one waits for news", async () => {
  const shown = async (home: string, now: number) => {
    const [first, ...rest] = await read(home);
    return combine("x", [first!, ...rest], now).windows.map((w) => [w.id, w.usedPct]);
  };
  const reset = START / 1000 + 3600;
  const both = count(1, slot(10, reset, 300), { secondary: slot(20) });
  const later = (reset + 60) * 1000;
  const s = setup();
  s.write("a", meta(0), both);
  assert.deepEqual(await shown(s.home, later), [["codex:300", null], ["codex:10080", 20]]);
  s.write("a", meta(0), both, count(2, slot(21), { limit_id: "codex_mini" }), count(3, { percent: 1 }, { secondary: slot(21) }));
  assert.equal((await shown(s.home, later)).some(([id]) => id === "codex:300"), true, "neither lists the plan's limits");
  s.write("a", meta(0), both, count(2, slot(21), { plan_type: "prolite" }));
  assert.deepEqual(await shown(s.home, later - 120_000), [["codex:300", 10], ["codex:10080", 21]]);
  assert.deepEqual(await shown(s.home, later), [["codex:10080", 21]]);
});

test("a limit that still exists is not taken for a lost one", async () => {
  const shown = async (home: string) => {
    const [first, ...rest] = await read(home);
    return combine("x", [first!, ...rest], (START / 1000 + 3660) * 1000).windows.map((w) => w.id);
  };
  const soon = START / 1000 + 3600;
  const s = setup();
  s.write("a", meta(0), count(1, slot(5, soon, 300), { limit_id: "codex_mini" }), count(2, slot(20)));
  assert.deepEqual(await shown(s.home), ["codex:10080", "codex_mini:300"], "a limit on one model is reported apart");
  s.write("a", meta(0), count(1, slot(20)), count(9, slot(20)));
  s.write("b", meta(2), count(5, slot(10, soon, 300), { secondary: slot(20) }));
  assert.deepEqual(await shown(s.home), ["codex:300", "codex:10080"], "old numbers written again list old limits");
});

test("one damaged date, unreadable folder or large last line does not hide the rest", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)), count(2, slot(11, RESET * 1000)), count(3, slot(12, 1e300)));
  assert.deepEqual((await read(s.home))[0]?.windows.map((w) => [w.usedPct, w.resetsAt.length]), [[10, 24]]);
  s.write("a", meta(0), count(1, slot(10)), line(2, "response_item", { image: "x".repeat(300_000) }));
  assert.deepEqual(await used(s.home), { [key("a")]: [10] });
  const locked = path.join(s.home, "sessions", "2026", "12", "24");
  mkdirSync(locked, { mode: 0o000 });
  assert.deepEqual(await used(s.home), { [key("a")]: [10] });
  chmodSync(locked, 0o700);
});

test("notes when a number was first seen", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)), count(5, slot(10)), count(9, slot(10)));
  const [window] = (await read(s.home))[0]!.windows;
  assert.deepEqual([window?.observedAt, window?.since], [at(9), at(1)]);
});

test("limits with their own name stay apart", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(40)), count(2, slot(5), { limit_id: "codex_mini" }));
  assert.deepEqual((await read(s.home))[0]?.windows.map((w) => [w.id, w.scope]), [["codex:10080", null], ["codex_mini:10080", "Codex Mini"]]);
});

test("a fork counts from where its own part starts", async () => {
  const s = setup();
  const fork = meta(0, { forked_from_id: "parent" });
  const applied = (thread_id: string) => line(2, "event_msg", { type: "thread_settings_applied", thread_id });
  s.write("a", fork, applied("parent"), count(1, slot(10)));
  assert.deepEqual(await used(s.home), {});
  s.write("a", fork, applied("parent"), count(1, slot(10)), applied("own"), count(3, slot(30)));
  assert.deepEqual(await used(s.home), { [key("a")]: [30] });
});

test("an older session may run on the account that signed in later", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)), count(20, slot(80)));
  s.write("b", meta(10, { creator_account_id: "b" }), count(11, slot(50)));
  const quota = new CodexQuota();
  const readings = await read(s.home, quota);
  assert.deepEqual(Object.fromEntries(readings.map((r) => [r.key, r.windows[0]?.usedPct])), { [key("a")]: 10, [key("b")]: 50, null: 80 });
  assert.equal(quota.currentAccount(s.home), key("b"));
  assert.equal(quota.currentAccount("/elsewhere"), null);
});

const byKey = async (home: string, quota?: CodexQuota) =>
  Object.fromEntries((await read(home, quota)).map((r) => [r.key, r.windows.map((w) => w.usedPct)]));

test("numbers of another account do not count for the one that started the session", async () => {
  const s = setup();
  const quota = new CodexQuota();
  s.write("a", meta(0), count(1, since(-5000, 50)));
  await read(s.home, quota);
  // The filler puts the account's own numbers far from the end of the file.
  appendFileSync(s.file("a"), line(2, "response_item", { text: "x".repeat(600_000) }) + count(20, since(-90_000, 70)) + count(21, since(-90_000, 71)) + refused(22));
  const expected = { [key("a")]: [50], null: [71] };
  assert.deepEqual(await byKey(s.home, quota), expected);
  assert.deepEqual(await byKey(s.home), expected, "also after a restart");
  assert.equal(quota.currentAccount(s.home), null);
  assert.deepEqual(quota.readings().map((r) => r.limitReached?.at), [undefined, at(22)]);
  appendFileSync(s.file("a"), count(30, since(-5000, 52)));
  assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [52], null: [71] }, "back on the first account");
  assert.equal(quota.currentAccount(s.home), key("a"));
});

test("an account last seen in a period that is over is still told apart", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(5 - WEEK, 50)), count(20, since(-90_000, 70)));
  assert.deepEqual(await byKey(s.home), { [key("a")]: [50], null: [70] });
  s.write("a", meta(0), count(1, since(5 - WEEK, 50)), count(20, since(6, 1)));
  assert.deepEqual(await byKey(s.home), { [key("a")]: [1] }, "the next period of the same account");
});

test("an early reset in a running session counts for its account, unless others are in use", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(-5000, 50)), count(20, since(15, 2)));
  const [reading, ...rest] = await read(s.home);
  assert.deepEqual([reading?.key, reading?.windows[0]?.usedPct, reading?.windows[0]?.replaced?.usedPct, rest.length], [key("a"), 2, 50, 0]);

  s.write("b", meta(-50, { creator_account_id: "b" }), count(-49, since(-9000, 10)));
  assert.deepEqual(await byKey(s.home), { [key("b")]: [10], [key("a")]: [50], null: [2] });
  s.write("c", meta(30), count(31, since(15, 3)));
  assert.deepEqual(await byKey(s.home), { [key("b")]: [10], [key("a")]: [3], null: [2] }, "a new session settles it");
  appendFileSync(s.file("a"), count(40, since(15, 4)));
  assert.deepEqual((await byKey(s.home))[key("a")], [4], "then the running one counts again");
});

test("with several accounts, another plan is another account", async () => {
  const s = setup();
  s.write("b", meta(-50, { creator_account_id: "b" }), count(-49, since(-9000, 10)));
  s.write("a", meta(0), count(1, since(-WEEK, 50)), count(20, since(15, 2), { plan_type: "pro" }));
  assert.deepEqual((await byKey(s.home))[key("a")], [50]);
});

test("a number reported late by a long reply is not taken for another account", async () => {
  const s = setup();
  s.write("a", meta(0), count(600, since(-5000, 50)));
  s.write("b", meta(2), count(700, since(300, 1)), count(800, since(300, 2)));
  assert.deepEqual(await byKey(s.home), { [key("a")]: [2] });
});

test("numbers of two unknown accounts do not add up to one", async () => {
  const s = setup();
  const none = { creator_account_id: null };
  s.write("a", meta(0, none), count(1, since(-5000, 50)), count(2, since(-5000, 5), { limit_id: "codex_mini" }), count(20, since(-90_000, 70)));
  assert.deepEqual(await byKey(s.home), { null: [70] });
});

test("a refused first request does not vouch for the numbers after it", async () => {
  const s = setup();
  s.write("b", meta(-50, { creator_account_id: "b" }), count(-49, since(-9000, 10)));
  s.write("a", meta(0), count(1, since(-5000, 95)));
  s.write("c", meta(10), refused(11), count(60, since(40, 3)));
  assert.deepEqual(await byKey(s.home), { [key("b")]: [10], [key("a")]: [95], null: [3] });
});

test("a reset time that shifts a little is still the same account", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(-5000, 50)), count(20, since(-4800, 51)));
  assert.deepEqual(await byKey(s.home), { [key("a")]: [51] });
});

test("a running session on the account that signed in later leaves that one current", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(-5000, 50)), count(20, since(-90_000, 12)));
  s.write("b", meta(10, { creator_account_id: "b" }), count(11, since(-90_000, 11)));
  const quota = new CodexQuota();
  await read(s.home, quota);
  assert.equal(quota.currentAccount(s.home), key("b"));
});

test("a late report of a week that is over does not replace the current one", async () => {
  for (const change of [{}, { creator_account_id: null }]) {
    const s = setup();
    s.write("a", meta(0, change), count(1, since(100 - WEEK, 80)), count(2600, since(100 - WEEK, 81)));
    s.write("b", meta(150, change), count(200, since(150, 2)));
    assert.deepEqual(Object.values(await byKey(s.home)), [[2]]);
  }
});

test("a new session corrects numbers that were credited to the wrong account", async () => {
  const s = setup();
  // The other account starts its week after this one was last seen, so the switch does not show.
  s.write("a", meta(0), count(1, since(-5000, 92)), count(60, since(50, 1)));
  assert.deepEqual(await byKey(s.home), { [key("a")]: [1] });
  s.write("b", meta(100), count(110, since(-5000, 93)));
  const quota = new CodexQuota();
  assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [93] });
  assert.equal(quota.currentAccount(s.home), key("a"));
});

test("deleted numbers do not come back as the period before", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(-5000, 80)), count(20, since(15, 2)));
  const quota = new CodexQuota();
  assert.equal((await read(s.home, quota))[0]?.windows[0]?.replaced?.usedPct, 80);
  await quota.ignore(START + 10_000);
  assert.equal((await read(s.home, quota))[0]?.windows[0]?.replaced, null);
});

test("deleting readings does not change whose the next ones are", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, since(-5000, 50)), count(20, since(-90_000, 70)));
  const quota = new CodexQuota();
  await read(s.home, quota);
  const restarted = new CodexQuota();
  for (const each of [quota, restarted]) await each.ignore(START + 21_000);
  assert.deepEqual(await byKey(s.home, quota), {});
  appendFileSync(s.file("a"), count(30, since(-90_000, 71)));
  for (const each of [quota, restarted]) assert.deepEqual(await byKey(s.home, each), { null: [71] });
});

test("a very long session is read in full", async () => {
  const s = setup();
  const numbers = Array.from({ length: 160_000 }, (_, i) => count(i / 100, slot(i % 2 ? 10 : 11)));
  s.write("a", meta(0), numbers.join(""), count(2000, slot(12)));
  assert.deepEqual(await used(s.home), { [key("a")]: [12] });
});

test("ignores other providers, chat that quotes the format, and old files", async () => {
  const s = setup();
  s.write("a", meta(0, { model_provider: "mine" }), count(1, slot(10)));
  s.write("b", meta(0), line(1, "response_item", { type: "message", text: count(1, slot(99)), rate_limits: { primary: slot(99) } }));
  s.write("c", meta(0), count(1, slot(10)));
  utimesSync(s.file("c"), new Date(), new Date(Date.now() - 8 * 86_400_000));
  writeFileSync(path.join(s.home, "sessions", "notes.jsonl"), meta(0) + count(1, slot(10)));
  assert.deepEqual(await used(s.home), {});
});

/** OpenAI with the ChatGPT login under another name, as people write it to turn off websockets. */
const HTTP = `
model_provider = "openai-http"
[model_providers.openai-http]
name = "OpenAI"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
`;
const named = (second: number, change: object = {}) => meta(second, { model_provider: "openai-http", ...change });

test("OpenAI under another name counts, by what the config of the same Codex home says", async () => {
  const s = setup();
  const config = (text: string) => writeFileSync(path.join(s.home, "config.toml"), text);
  s.write("a", named(0), count(1, slot(10)));
  assert.deepEqual(await used(s.home), {}, "no config");
  config(HTTP);
  assert.deepEqual(await used(s.home), { [key("a")]: [10] });
  config(HTTP.replaceAll("openai-http", "renamed"));
  assert.deepEqual(await used(s.home), {}, "nothing says what the old name meant");

  const other = setup();
  other.write("a", named(0, { creator_account_id: "b" }), count(1, slot(70)));
  writeFileSync(path.join(other.home, "config.toml"), `${HTTP}base_url = "https://relay.example.invalid/v1"\n`);
  config(HTTP);
  const quota = new CodexQuota();
  await quota.scan([s.home, other.home]);
  assert.deepEqual(quota.readings().map((r) => r.key), [key("a")], "each home has names of its own");
});

test("only an entry that is OpenAI with the ChatGPT login counts", () => {
  const counts = (toml: string) => modelProviders(toml).get("openai-http") ?? null;
  const entry = (...lines: string[]) => counts(`${HTTP}${lines.join("\n")}`);
  assert.equal(entry(), true);
  assert.equal(entry('base_url = "https://chatgpt.com/backend-api/codex/" # the same place', "stream_max_retries = 3"), true);
  for (const line of [
    'base_url = "https://relay.example.invalid/v1"',
    'base_url = "https://chatgpt.com.example.invalid/backend-api/codex"',
    '"base_url" = "https://relay.example.invalid/v1"',
    '"base\\u005furl" = "https://relay.example.invalid/v1"',
    'base_url = """https://relay.example.invalid/v1"""',
    'env_key = "KEY"',
    'experimental_bearer_token = "private"',
    'http_headers = { Authorization = "private" }',
    'http_headers.Authorization = "private"',
    '[model_providers.openai-http.auth]\ncommand = "print-token"',
    '[ model_providers . "openai-http" . env_http_headers ]\nAuthorization = "KEY"',
    "something_new = true",
  ]) assert.equal(entry(line), false, line);
  assert.equal(counts(HTTP.replace("requires_openai_auth = true", "")), false);
  assert.equal(counts(HTTP.replace("requires_openai_auth = true", "requires_openai_auth = false")), false);
  assert.equal(counts(HTTP.replace("requires_openai_auth = true", 'requires_openai_auth = "true"')), false);
});

test("finds the entries of a config however it is written, and trusts none of a broken one", () => {
  const counts = (toml: string) => modelProviders(toml).get("openai-http") ?? null;
  const rest = `
notes = """
[model_providers.openai-http]
base_url = "https://relay.example.invalid" \\"""
"""
paths = ['C:\\x', "#", [1, 2.5], { model_providers = { openai-http = { env_key = "K" } } },
] # a comment with "
since = 1979-05-27 07:32:00.5-07:00
face = "\\U0001F600"
[projects."/tmp/a.b"]
trust_level = "trusted"
[[hooks]]
command = 'say "hi"'
`;
  assert.equal(counts(rest + HTTP.replace(/.*\n.*\n/, "")), true);
  assert.equal(counts(HTTP.replaceAll("\n", "\r\n")), true);
  assert.equal(counts('model_providers.openai-http.requires_openai_auth = true'), true);
  assert.equal(counts('[model_providers]\nopenai-http = { name = "OpenAI", requires_openai_auth = true }'), true);
  assert.equal(counts('model_providers = { openai-http = { requires_openai_auth = true, base_url = "https://relay.example.invalid" } }'), false);
  assert.equal(counts(`notes = """${HTTP}"""`), null, "only text");
  assert.equal(counts(HTTP.replaceAll("\n", "\n# ")), null, "only a comment");
  assert.equal(counts(`notes = '''${"x\n".repeat(300_000)}'''\n${HTTP}`), true, "a long text");
  assert.equal(counts(`${HTTP}[model_providers."\\U0000006fpenai-http".http_headers]\nAuthorization = "private"`), null, "the same name, written so that it is not recognized");
  for (const broken of ['notes = "', "notes = ", "= 1", "[model_providers.openai-http", "a = [1", "a = {", "a b", "\u0000"]) {
    assert.equal(counts(`${HTTP}\n${broken}`), null, broken);
  }
});

test("sessions follow a change of the config while Paseo runs", async () => {
  const s = setup();
  const quota = new CodexQuota();
  const config = (text: string) => writeFileSync(path.join(s.home, "config.toml"), text);
  s.write("a", meta(0), count(1, slot(10)), count(5, slot(11)));
  s.write("b", named(2), count(3, slot(20)), count(4, slot(21)));
  const relay = `${HTTP}base_url = "https://relay.example.invalid/v1"\n`;
  config(relay);
  assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [11] });
  config(HTTP);
  appendFileSync(s.file("b"), count(6, slot(22)));
  assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [22] });
  for (const gone of ["", "broken = ["]) {
    config(gone);
    appendFileSync(s.file("b"), count(gone ? 8 : 7, slot(gone ? 24 : 23)));
    assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [gone ? 24 : 23] }, "an open session goes on with what it started with");
  }
  let shown: number | undefined;
  quota.onChange(() => (shown = quota.readings()[0]?.windows[0]?.usedPct));
  config(relay);
  assert.deepEqual(await byKey(s.home, quota), { [key("a")]: [11] }, "the name now means another account");
  assert.equal(shown, 11, "and that is said although no number came in");
});

test("a session counts from the archive, once, and its accounts stay apart", async () => {
  const s = setup();
  const archive = path.join(s.home, "archived_sessions");
  const archived = (name: string) => path.join(archive, `rollout-${name}.jsonl`);
  mkdirSync(archive);
  const quota = new CodexQuota();
  s.write("a", meta(0), count(1, since(-5000, 50)), count(2, since(-5000, 51)));
  await read(s.home, quota);
  const before = quota.readings();
  let changes = 0;
  quota.onChange(() => changes++);
  renameSync(s.file("a"), archived("a"));
  await quota.update();
  assert.deepEqual(await read(s.home, quota), before);
  assert.equal(changes, 0, "a move is no news");
  assert.deepEqual(await read(s.home), before, "also after a restart");
  // The archive holds the only session of the other account.
  writeFileSync(archived("b"), meta(10, { creator_account_id: "b" }) + count(11, since(-90_000, 30)));
  appendFileSync(archived("a"), count(20, since(-90_000, 31)));
  const expected = { [key("a")]: [51], [key("b")]: [30], null: [31] };
  assert.deepEqual(await byKey(s.home, quota), expected);
  assert.deepEqual(await byKey(s.home), expected);
  assert.equal(quota.currentAccount(s.home), key("b"));
  renameSync(archived("a"), s.file("a"));
  assert.deepEqual(await byKey(s.home, quota), expected, "taken out of the archive again");
  copyFileSync(s.file("a"), archived("a"));
  assert.deepEqual(await byKey(s.home, quota), expected, "in both places");
  rmSync(path.join(s.home, "sessions"), { recursive: true });
  assert.deepEqual(await byKey(s.home), expected);
  assert.equal(quota.failed, false);
});

test("an archive that cannot be read is said", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)));
  mkdirSync(path.join(s.home, "archived_sessions"), { mode: 0o000 });
  const quota = new CodexQuota();
  assert.equal((await read(s.home, quota)).length, 1);
  assert.equal(quota.failed, true);
  chmodSync(path.join(s.home, "archived_sessions"), 0o700);
});

test("flags a new format and clears the flag", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)), count(2, { percent: 11 }));
  const [reading] = await read(s.home);
  assert.deepEqual([reading?.formatChanged, reading?.windows[0]?.usedPct], [true, 10]);
  appendFileSync(s.file("a"), count(3, slot(12)));
  assert.equal((await read(s.home))[0]?.formatChanged, false);
});

test("reads only what is added, and waits for a line to be complete", async () => {
  const s = setup();
  const quota = new CodexQuota();
  let changes = 0;
  quota.onChange(() => changes++);
  s.write("a", meta(0), line(0, "x", { text: "é".repeat(3_000_000) }), count(1, slot(10)));
  const now = async () => (await read(s.home, quota))[0]?.windows[0]?.usedPct;
  assert.equal(await now(), 10);
  const next = count(2, slot(11));
  appendFileSync(s.file("a"), next.slice(0, 50));
  assert.equal(await now(), 10);
  appendFileSync(s.file("a"), next.slice(50));
  assert.equal(await now(), 11);
  assert.equal(await now(), 11);
  assert.equal(changes, 2);
  s.write("a", meta(0), count(3, slot(12)));
  assert.equal(await now(), 12, "a replaced file is read again");
});

test("deleted readings do not come back from the files", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)));
  const quota = new CodexQuota();
  assert.equal((await read(s.home, quota)).length, 1);
  await quota.ignore(START + 1000);
  assert.equal((await read(s.home, quota)).length, 0);
  const restarted = new CodexQuota();
  await restarted.ignore(START + 1000);
  assert.equal((await read(s.home, restarted)).length, 0);
  appendFileSync(s.file("a"), count(2, slot(11)));
  assert.equal((await read(s.home, restarted)).length, 1);
});

test("follows a session file that Codex keeps open, and survives a missing folder", async () => {
  const s = setup();
  s.write("a", meta(0), count(1, slot(10)));
  const quota = new CodexQuota();
  const changed = () => new Promise<void>((resolve) => void quota.onChange(resolve));
  const first = changed();
  const stop = watchCodex(quota, [s.home, path.join(s.home, "missing")]);
  await first;
  // macOS sends no file event until the file is closed.
  const open = openSync(s.file("a"), "a");
  const second = changed();
  writeSync(open, count(2, slot(11)));
  await second;
  assert.equal(quota.readings()[0]?.windows[0]?.usedPct, 11);
  closeSync(open);
  stop();
});

test("starts quickly with thousands of session files", async () => {
  const s = setup();
  const filler = line(0, "response_item", { text: "x".repeat(20_000) });
  for (let i = 0; i < 5000; i++) s.write(String(i), meta(0), ...(i % 10 ? [] : [filler, filler]), count(1 + i / 10, slot(10 + i / 100)));
  const started = performance.now();
  assert.equal((await read(s.home))[0]?.windows.length, 1);
  assert.ok(performance.now() - started < 1500, `took ${performance.now() - started} ms`);
});
