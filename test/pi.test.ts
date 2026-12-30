import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PI_EXTENSION_SOURCE } from "../server/pi-extension-source.ts";
import { readSavedReadings } from "../server/store.ts";
import type { Reading } from "../shared/quota.ts";
import { viewQuota } from "../shared/view.ts";

const SOURCE = path.join(import.meta.dirname, "../server/pi-extension.mjs");
const RESET = Math.floor(Date.now() / 1000) + 86_400;

async function load() {
  const data = mkdtempSync(path.join(tmpdir(), "pi-"));
  const file = path.join(data, "pi-extension-test.mjs");
  copyFileSync(SOURCE, file);
  const handlers = new Map<string, (event: unknown, context?: unknown) => unknown>();
  const { default: extension } = await import(file);
  extension({ on: (name: string, handler: () => void) => handlers.set(name, handler) });
  const send = (event: object, provider = "openai-codex") =>
    assert.equal(handlers.get("provider_stream_event")!({ data: event, provider }), undefined, "Pi must not wait");
  /** The extension saves in order, so all from before is saved once a reply of one more user is. */
  const settle = async () => {
    const last = path.join(data, "accounts", `chatgpt.pi.${createHash("sha256").update("last").digest("hex")}.json`);
    send(limits(1, {}, { reset_at: RESET - 5000 }));
    send({ type: "response.created", response: { safety_identifier: "last" } });
    const giveUpAt = Date.now() + 20_000;
    while (!existsSync(last)) {
      assert.ok(Date.now() < giveUpAt, "nothing was saved");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    rmSync(last);
  };
  /** The event, then the end of its reply, which names the user if there is one. */
  const stream = async (event: object, provider = "openai-codex", user?: string) => {
    send(event, provider);
    send({ type: "response.completed", response: { safety_identifier: user } }, provider);
    await settle();
  };
  /** Over HTTP. A reply that fails has headers too, but no stream that names the user. */
  const respond = async (headers: Record<string, string>, provider = "openai-codex") => {
    assert.equal(handlers.get("after_provider_response")!({ status: 200, headers }, { model: { provider } }), undefined);
    send({ type: "response.completed", response: {} }, provider);
    await settle();
  };
  const headers = (values: Record<string, string>) => handlers.get("after_provider_response")!({ status: 429, headers: values }, { model: { provider: "openai-codex" } });
  const request = () => assert.equal(handlers.get("before_provider_request")!({ payload: { input: "private" } }), undefined, "Pi would send this instead");
  return { data, send, settle, stream, respond, headers, request, extension, reading: async () => (await readSavedReadings(data))[0] };
}
/** The shape OpenAI sent to Pi 1.11.0 on 2026-12-26. */
const limits = (used_percent: number, change: object = {}, slot: object = {}) => ({
  type: "codex.rate_limits",
  plan_type: "prolite",
  rate_limits: { allowed: true, limit_reached: false, primary: { used_percent, window_minutes: 10_080, reset_after_seconds: 86_400, reset_at: RESET, ...slot }, secondary: null },
  code_review_rate_limits: null,
  additional_rate_limits: null,
  credits: { has_credits: false, unlimited: false, balance: "0" },
  promo: null,
  ...change,
});

test("the embedded extension matches pi-extension.mjs", () => {
  assert.equal(PI_EXTENSION_SOURCE, readFileSync(SOURCE, "utf8"), "run `npm run build:collectors`");
});

test("saves what ChatGPT sends with a reply", async () => {
  const pi = await load();
  await pi.stream(limits(7));
  const reading = await pi.reading();
  assert.deepEqual([reading?.subscription, reading?.harness, reading?.key, reading?.plan], ["chatgpt", "pi", null, "ChatGPT Pro Lite"]);
  assert.deepEqual(reading?.windows.map((w) => [w.id, w.durationSeconds, w.usedPct, w.resetsAt]), [["codex:10080", 604_800, 7, new Date(RESET * 1000).toISOString()]]);
  assert.equal(reading?.limitReached, null);
  assert.deepEqual(readdirSync(path.join(pi.data, "accounts")), ["chatgpt.pi.unknown.json"]);
});

test("notes when ChatGPT listed every limit, at the time of the numbers", async () => {
  const pi = await load();
  await pi.stream(limits(7));
  const first = await pi.reading();
  assert.equal(first?.completeAt, first?.windows[0]?.observedAt);
  await pi.stream(limits(5, { limit_name: "codex_mini" }));
  assert.equal((await pi.reading())?.completeAt, first?.completeAt);
});

test("reads the headers when Pi falls back to HTTP", async () => {
  const pi = await load();
  await pi.respond({ "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(RESET) });
  assert.deepEqual((await pi.reading())?.windows.map((w) => [w.id, w.usedPct]), [["codex:300", 12]]);
  assert.equal((await pi.reading())?.formatChanged, false);
});

const USER = createHash("sha256").update("user-1").digest("hex");
const piReadings = async (data: string) =>
  Object.fromEntries((await readSavedReadings(data)).map((r) => [r.userKey ?? "unknown", r.windows.map((w) => w.usedPct)]));

test("keeps each user's numbers apart, also when they come before the user", async () => {
  const pi = await load();
  pi.send(limits(7));
  pi.send({ type: "response.created", response: { safety_identifier: "user-1", instructions: "private" } });
  await pi.settle();
  assert.deepEqual(await piReadings(pi.data), { [USER]: [7] });
  assert.doesNotMatch(readFileSync(path.join(pi.data, "accounts", `chatgpt.pi.${USER}.json`), "utf8"), /user-1|private/);
  await pi.stream(limits(40), "openai-codex", "user-2");
  await pi.stream(limits(9));
  assert.deepEqual(Object.values(await piReadings(pi.data)).flat().sort(), [40, 7, 9].sort(), "a reply that names no one stays apart");
});

test("a refusal goes to the user whose limit ends then", async () => {
  const pi = await load();
  await pi.stream(limits(99), "openai-codex", "user-1");
  await pi.stream({ type: "error", error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET } });
  const [reading, ...rest] = await readSavedReadings(pi.data);
  assert.deepEqual([reading?.userKey, reading?.limitReached?.resetsAt, rest.length], [USER, new Date(RESET * 1000).toISOString(), 0]);
  await pi.stream({ type: "error", error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET + 9000 } });
  assert.equal((await readSavedReadings(pi.data)).length, 2);
});

test("a refusal that fits two users goes to neither", async () => {
  const pi = await load();
  await pi.stream(limits(99), "openai-codex", "user-1");
  await pi.stream(limits(98), "openai-codex", "user-2");
  await pi.stream({ type: "error", error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET } });
  assert.deepEqual((await readSavedReadings(pi.data)).filter((r) => r.limitReached).map((r) => r.userKey), [undefined]);
});

const HOUR = 3600;
/** The headers of one limit. `hours` is when it resets. */
const header = (name: string, used: number, hours: number) =>
  ({ "x-codex-plan-type": "prolite", [`x-${name}-primary-used-percent`]: `${used}`, [`x-${name}-primary-window-minutes`]: "10080", [`x-${name}-primary-reset-at`]: `${RESET + hours * HOUR}` });
const mini = (used: number, hours = 9) => limits(used, { limit_name: "codex_mini" }, { reset_at: RESET + hours * HOUR });
const plan = (used: number, hours = 0) => limits(used, {}, { reset_at: RESET + hours * HOUR });
/** Codex on an account that uses `usedPct` of the week that resets then. */
const codex = (key: string, usedPct: number, hours: number): Reading => ({
  subscription: "chatgpt", harness: "codex", key, userKey: createHash("sha256").update(key).digest("hex"), label: "", plan: "ChatGPT Pro Lite", completeAt: null, limitReached: null, formatChanged: false, signedIn: false,
  windows: [{ id: "codex:10080", durationSeconds: 604_800, scope: null, usedPct, resetsAt: new Date((RESET + hours * HOUR) * 1000).toISOString(), observedAt: new Date(Date.now() - 60_000).toISOString(), replaced: null }],
});
/** What each account shows, with what Pi saved. */
async function cards(data: string, ...known: Reading[]) {
  const own = { readings: [...known, ...(await readSavedReadings(data))], harnesses: { "claude-code": true, codex: true, pi: true }, showEmail: true };
  const accounts = viewQuota(own, [own], Date.now())[0]?.accounts ?? [];
  return Object.fromEntries(accounts.map(({ id, windows, limitReached }) => [id.slice("chatgpt:".length), [...windows.map((w) => w.usedPct), ...(limitReached ? ["refused"] : [])]]));
}

test("a limit of one account never shows on the account Pi switched to", async () => {
  for (const known of [[codex("X", 3, 40), codex("Y", 54, 0)], [codex("X", 3, 40)], [codex("Y", 54, 0)], []]) {
    const pi = await load();
    await pi.respond({ ...header("codex", 3, 40), ...header("codex-mini", 80, 30) });
    await pi.respond(header("codex", 55, 0));
    const shown = await cards(pi.data, ...known);
    assert.deepEqual(shown[known.some(({ key }) => key === "Y") ? "Y" : "pi:0"], [55], `${known.length}`);
    assert.doesNotMatch(JSON.stringify(shown), /80/, "it comes back with the next reply on that account");
  }
  // Over WebSocket each limit can come alone, so nothing says whose this one is.
  const pi = await load();
  await pi.stream(mini(80));
  await pi.stream(plan(55));
  assert.deepEqual(await cards(pi.data, codex("X", 3, 40), codex("Y", 54, 0)), { X: [3], Y: [55], "pi:0": [80] });
  await pi.stream(mini(20, 30));
  assert.deepEqual(await cards(pi.data, codex("X", 3, 40), codex("Y", 54, 0)), { X: [3], Y: [54], "pi:0": [20] });
});

test("numbers of a reply that failed or was stopped do not go to the user of the next one", async () => {
  const respond = async (pi: Awaited<ReturnType<typeof load>>, between: () => void) => {
    between();
    pi.send(plan(5, 40));
    pi.send({ type: "response.completed", response: { safety_identifier: "Y" } });
    await pi.settle();
    assert.deepEqual((await cards(pi.data))[`user:${createHash("sha256").update("Y").digest("hex")}`], [5]);
  };
  const http = await load();
  await respond(http, () => {
    http.headers({ ...header("codex", 100, 0), ...header("codex-mini", 100, 9) });
    http.headers(header("codex", 5, 40));
  });
  const stopped = await load();
  await respond(stopped, () => {
    stopped.send(mini(80));
    stopped.request();
  });
  const refused = await load();
  await respond(refused, () => {
    refused.send(mini(80));
    refused.send({ type: "error", error: { type: "server_error" } });
  });
});

test("a refusal that comes with numbers goes by those", async () => {
  const pi = await load();
  await pi.stream(plan(30, 50), "openai-codex", "user-1");
  await pi.stream(mini(20, 0), "openai-codex", "user-1");
  pi.send(plan(100));
  await pi.stream({ type: "error", error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET } });
  assert.deepEqual(await cards(pi.data), { "pi:0": [100, "refused"], [`user:${USER}`]: [30, 20] });
});

test("limits that come apart in one reply have one time", async () => {
  const pi = await load();
  pi.send(plan(12));
  await new Promise((resolve) => setTimeout(resolve, 3));
  pi.send(mini(80));
  const seenAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 3));
  pi.send({ type: "response.completed", response: {} });
  await pi.settle();
  const reading = await pi.reading();
  assert.ok(Date.parse(reading!.completeAt!) <= seenAt, "not the end of the reply");
  assert.equal(new Set([...reading!.windows.map((w) => w.observedAt), reading!.completeAt]).size, 1);
  assert.deepEqual(await cards(pi.data, codex("X", 11, 0)), { X: [12, 80] });
});

test("starts again when a reply cannot be of the account in the file", async () => {
  const day = 24 * HOUR;
  const five = (used: number, seconds: number) => limits(used, {}, { window_minutes: 300, reset_at: Math.floor(Date.now() / 1000) + seconds });
  for (const [first, second, expected] of [
    [plan(0, 40), plan(55), [55]], // This week had begun long before the first reply, although that one showed no use.
    [five(20, HOUR), plan(55), [55]], // The limits of a plan come together.
    [mini(70, 30), mini(20, 9), [20]],
    [plan(12), limits(1, { plan_type: "plus" }), [1]],
  ] as const) {
    const pi = await load();
    if (first !== undefined) await pi.stream({ ...first });
    await pi.stream(limits(33, { limit_name: "codex_other" }, { reset_at: RESET + day }));
    await pi.stream({ ...second });
    assert.deepEqual(await cards(pi.data), { "pi:0": expected });
  }
});

test("a refusal of one account never shows on the account Pi switched to", async () => {
  const refusal = (hours: number) => ({ type: "error", error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET + hours * HOUR } });
  const pi = await load();
  await pi.stream(plan(55));
  await pi.stream(refusal(40));
  assert.deepEqual(await cards(pi.data, codex("Y", 54, 0)), { Y: [55], "pi:0": ["refused"] });
  await pi.stream(refusal(0));
  assert.deepEqual(await cards(pi.data, codex("Y", 54, 0)), { Y: [55, "refused"] });
});

test("one account keeps its limits, however they come", async () => {
  const both = { ...header("codex", 12, 0), ...header("codex-mini", 80, 9) };
  // In one reply, over HTTP. The second reply has fewer, and the first limit is still certain.
  const http = await load();
  await http.respond(both);
  assert.deepEqual([await cards(http.data), await cards(http.data, codex("X", 11, 0))], [{ "pi:0": [12, 80] }, { X: [12, 80] }]);
  // Each in a reply of its own, in any order, with and without a user.
  for (const user of [undefined, "X"]) {
    for (const replies of [[plan(12), mini(80)], [mini(80), plan(12)], [plan(10), mini(80), plan(12)], [mini(70), plan(12), mini(80)]]) {
      const pi = await load();
      for (const reply of replies) await pi.stream(reply, "openai-codex", user);
      assert.deepEqual(Object.values(await cards(pi.data)), [[12, 80]]);
      const known = await cards(pi.data, codex("X", 11, 0));
      assert.deepEqual(known, user ? { X: [12, 80] } : { X: [12], "pi:0": [80] }, "never lost");
    }
  }
});

test("one account keeps its model limit when its week ends, and not when the week ends early", async () => {
  const saved = (data: string, usedPct: number, hours: number) => {
    const file = path.join(data, "accounts", "chatgpt.pi.unknown.json");
    const text = JSON.parse(readFileSync(file, "utf8"));
    text.windows["codex:10080"] = { usedPct, resetsAt: new Date(Date.now() + hours * HOUR * 1000).toISOString(), observedAt: new Date(Date.now() - 2 * HOUR * 1000).toISOString() };
    writeFileSync(file, JSON.stringify(text));
  };
  const week = (used: number) => limits(used, {}, { reset_at: Math.floor(Date.now() / 1000) + 168 * HOUR });
  for (const [usedPct, hours, expected] of [[90, -1, [1, 80]], [0, 166, [1, 80]], [90, 20, [1]]] as const) {
    const pi = await load();
    await pi.stream(mini(80));
    saved(pi.data, usedPct, hours);
    await pi.stream(week(1));
    assert.deepEqual(await cards(pi.data), { "pi:0": expected });
  }
});

test("reads every limit in the headers", async () => {
  const pi = await load();
  const family = (name: string, used: string) => ({ [`x-${name}-primary-used-percent`]: used, [`x-${name}-primary-window-minutes`]: "10080", [`x-${name}-primary-reset-at`]: String(RESET) });
  await pi.respond({ ...family("codex", "12"), ...family("codex-mini", "100"), "x-codex-plan-type": "plus" });
  const reading = await pi.reading();
  assert.deepEqual(reading?.windows.map((w) => [w.id, w.scope, w.usedPct]), [["codex:10080", null, 12], ["codex_mini:10080", "Codex Mini", 100]]);
  assert.equal(reading?.plan, "ChatGPT Plus");
});

test("ignores other providers, other events and rate limits per minute", async () => {
  const pi = await load();
  await pi.stream(limits(7), "xai");
  await pi.stream({ type: "response.output_text.delta", delta: "codex.rate_limits" });
  await pi.stream({ type: "error", error: { type: "rate_limit_exceeded" } });
  await pi.stream({ ...limits(7), rate_limits: { primary: null, secondary: null } });
  await pi.respond({ "x-ratelimit-remaining-requests": "5" });
  assert.deepEqual((await pi.reading())?.windows ?? [], []);
  assert.equal((await pi.reading())?.formatChanged ?? false, false);
});

test("records a refusal with its reset, until numbers come again", async () => {
  const pi = await load();
  await pi.stream(limits(99));
  await pi.stream({ type: "error", status: 429, error: { type: "usage_limit_reached", plan_type: "prolite", resets_at: RESET } });
  const refused = await pi.reading();
  assert.equal(refused?.limitReached?.resetsAt, new Date(RESET * 1000).toISOString());
  assert.equal(refused?.windows[0]?.usedPct, 99);
});

test("drops the old numbers when the plan changes", async () => {
  const pi = await load();
  await pi.stream(limits(50, {}, { window_minutes: 300 }));
  await pi.stream(limits(3, { plan_type: "plus" }));
  assert.deepEqual((await pi.reading())?.windows.map((w) => w.id), ["codex:10080"]);
});

test("stops when Pi is turned off, and replaces a damaged file", async () => {
  const pi = await load();
  await pi.stream(limits(7));
  writeFileSync(path.join(pi.data, "off-pi"), "");
  pi.send(limits(9));
  pi.send({ type: "response.completed", response: {} });
  // Nothing shows when it is done, because it saves nothing.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await pi.reading())?.windows[0]?.usedPct, 7);
  const other = await load();
  await other.stream(limits(7));
  writeFileSync(path.join(other.data, "accounts", "chatgpt.pi.unknown.json"), "{oops");
  await other.stream(limits(8));
  assert.equal((await other.reading())?.windows[0]?.usedPct, 8);
});

/** Several Pi processes that each save five limits at the same moment. */
async function saveTogether(data: string) {
  const session = `
    const [file, name, start, event] = process.argv.slice(1);
    const handlers = {};
    (await import(file)).default({ on: (type, handler) => (handlers[type] = handler) });
    await new Promise((resolve) => setTimeout(resolve, start - Date.now()));
    for (let i = 0; i < 5; i++) handlers.provider_stream_event({ data: { ...JSON.parse(event), limit_name: name + "_" + i }, provider: "openai-codex" });
    handlers.provider_stream_event({ data: { type: "response.completed", response: {} }, provider: "openai-codex" });`;
  const start = String(Date.now() + 1500);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => {
      const args = ["--input-type=module", "-e", session, path.join(data, "pi-extension-test.mjs"), `m${i}`, start, JSON.stringify(limits(7))];
      return new Promise((resolve) => spawn(process.execPath, args, { stdio: "inherit" }).on("exit", resolve));
    }),
  );
}

test("sessions that save at the same moment keep each other's numbers", async () => {
  const pi = await load();
  await saveTogether(pi.data);
  assert.equal((await pi.reading())?.windows.length, 40);
  assert.deepEqual(readdirSync(pi.data).filter((name) => name.startsWith("pi.lock")), []);
});

test("a lock left by a killed Pi does not stop saving, or let two in", async () => {
  for (const age of [5000, -3_600_000]) {
    const pi = await load();
    const lock = path.join(pi.data, "pi.lock");
    writeFileSync(lock, "");
    utimesSync(lock, new Date(), new Date(Date.now() - age));
    await saveTogether(pi.data);
    assert.equal((await pi.reading())?.windows.length, 40);
    assert.deepEqual(readdirSync(pi.data).filter((name) => name.startsWith("pi.lock")), []);
  }
});

test("never throws into Pi", async () => {
  const pi = await load();
  for (const event of [{}, { type: "codex.rate_limits" }, { type: "codex.rate_limits", rate_limits: "x" }, { type: "error" }, { type: "error", error: "x" }]) await pi.stream(event);
  pi.extension({ on: () => { throw new Error("unknown event"); } });
  pi.extension({});
  writeFileSync(path.join(pi.data, "blocked"), "");
  assert.equal(existsSync(path.join(pi.data, "blocked")), true);
});
