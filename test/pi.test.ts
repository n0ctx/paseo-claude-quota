import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PI_EXTENSION_SOURCE } from "../server/pi-extension-source.ts";
import { readSavedReadings } from "../server/store.ts";

const SOURCE = path.join(import.meta.dirname, "../server/pi-extension.mjs");
const RESET = Math.floor(Date.now() / 1000) + 86_400;

async function load() {
  const data = mkdtempSync(path.join(tmpdir(), "pi-"));
  const file = path.join(data, "pi-extension-test.mjs");
  copyFileSync(SOURCE, file);
  const handlers = new Map<string, (event: unknown, context?: unknown) => unknown>();
  const { default: extension } = await import(file);
  extension({ on: (name: string, handler: () => void) => handlers.set(name, handler) });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const send = (event: object, provider = "openai-codex") =>
    assert.equal(handlers.get("provider_stream_event")!({ data: event, provider }), undefined, "Pi must not wait");
  /** The event, then the end of its reply, which names the user if there is one. */
  const stream = async (event: object, provider = "openai-codex", user?: string) => {
    send(event, provider);
    send({ type: "response.completed", response: { safety_identifier: user } }, provider);
    await settle();
  };
  const respond = async (headers: Record<string, string>, provider = "openai-codex") => {
    assert.equal(handlers.get("after_provider_response")!({ status: 200, headers }, { model: { provider } }), undefined);
    send({ type: "response.completed", response: {} }, provider);
    await settle();
  };
  return { data, send, settle, stream, respond, extension, reading: async () => (await readSavedReadings(data))[0] };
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
  await pi.stream(limits(9));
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
