import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { QuotaAlerts } from "../server/alerts.ts";
import type { Reading } from "../shared/quota.ts";
import type { HostReadings } from "../shared/view.ts";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();
const DAY = 24 * HOUR;

function reading(week: number, five = 10, change: { weekReset?: number; age?: number; key?: string; label?: string } = {}): Reading {
  const { weekReset = NOW + 2 * DAY, age = 0, key = "A", label = "a@example.invalid" } = change;
  const window = (id: string, durationSeconds: number, usedPct: number, resetsAt: number) =>
    ({ id, durationSeconds, scope: null, usedPct, resetsAt: iso(resetsAt), observedAt: iso(NOW - age), replaced: null });
  return {
    subscription: "claude", harness: "claude-code", key, label, plan: "Claude Max", completeAt: null, limitReached: null, formatChanged: false, signedIn: true,
    windows: [window("five_hour", 18_000, five, NOW + HOUR), window("seven_day", 604_800, week, weekReset)],
  };
}
const host = (...readings: Reading[]): HostReadings => ({ readings, harnesses: { "claude-code": true, codex: true, pi: true }, showEmail: true });

function start(dir = mkdtempSync(path.join(tmpdir(), "alerts-"))) {
  const sent: PluginNotificationSendInput[] = [];
  const answer: { status: PluginNotificationSendResult["status"] } = { status: "sent" };
  const alerts = new QuotaAlerts(dir, async (input) => {
    assert.equal(input.key, undefined, "Paseo would drop the next step if it came within a minute");
    sent.push(input);
    return answer as PluginNotificationSendResult;
  });
  const check = async (own: HostReadings, locale = "en", now = NOW) => {
    await alerts.check(own, HOUR, locale, now);
    return sent.splice(0).map(({ title }) => title);
  };
  return { dir, alerts, sent, answer, check };
}

test("says each step once, also after a restart", async () => {
  const a = start();
  assert.deepEqual(await a.check(host(reading(60))), []);
  assert.deepEqual(await a.check(host(reading(80))), ["Claude · Weekly: 80% used"]);
  assert.deepEqual(await a.check(host(reading(86))), []);
  const b = start(a.dir);
  assert.deepEqual(await b.check(host(reading(87))), []);
  assert.deepEqual(await b.check(host(reading(96))), ["Claude · Weekly: 96% used"]);
  assert.deepEqual(await b.check(host(reading(100))), []);
});

test("a new period starts over", async () => {
  const { check } = start();
  await check(host(reading(96)));
  assert.deepEqual(await check(host(reading(82, 10, { weekReset: NOW + 3 * DAY }))), ["Claude · Weekly: 82% used"]);
});

test("warns early about a weekly limit, but not about a short one", async () => {
  const { check } = start();
  // A seventh of the week has passed, and four fifths of the 5 hours.
  assert.deepEqual(await check(host(reading(20, 79, { weekReset: NOW + 6 * DAY }))), ["Claude · Weekly may run out early"]);
  assert.deepEqual(await check(host(reading(30, 79, { weekReset: NOW + 6 * DAY }))), []);
  const other = start();
  await other.alerts.check(host(reading(60, 10, { weekReset: NOW + 4 * DAY })), HOUR, "zh-CN", NOW);
  assert.match(other.sent[0]!.title, /^Claude · 每周额度可能不够用$/);
  assert.match(other.sent[0]!.body, /^目前已用 60%。.+ 左右会用完。.+ 重置。$/);
});

test("both languages are complete sentences", async () => {
  for (const [locale, title, body] of [
    ["en", "Claude · 5-hour: used up", /^Resets .+\.$/],
    ["zh-CN", "Claude · 5 小时额度已用完", /重置。$/],
    ["fr", "Claude · 5-hour: used up", /^Resets .+\.$/],
  ] as const) {
    const { alerts, sent } = start();
    await alerts.check(host(reading(60, 100)), HOUR, locale, NOW);
    assert.equal(sent[0]!.title, title);
    assert.match(sent[0]!.body, body);
    assert.doesNotMatch(sent[0]!.body, /undefined|{{|Invalid/);
  }
});

test("a fuller limit does not swallow what there is to say about another", async () => {
  const { check } = start();
  assert.deepEqual(await check(host(reading(81, 97))), ["Claude · 5-hour: 97% used", "Claude · Weekly: 81% used"]);
  assert.deepEqual(await check(host(reading(82, 97))), []);
  const early = start();
  assert.deepEqual(await early.check(host(reading(60, 80, { weekReset: NOW + 4 * DAY }))), ["Claude · 5-hour: 80% used", "Claude · Weekly may run out early"]);
});

test("an account that gets its name later is not news", async () => {
  const { check } = start();
  const chatgpt = (change: Partial<Reading>): Reading => ({ ...reading(85), subscription: "chatgpt", harness: "pi", key: null, plan: "ChatGPT Pro", ...change });
  assert.deepEqual(await check(host(chatgpt({}))), ["ChatGPT · Weekly: 85% used"]);
  assert.deepEqual(await check(host(chatgpt({ userKey: "u" }))), []);
  assert.deepEqual(await check(host(chatgpt({ harness: "codex", key: "k", userKey: "u" }))), []);
});

test("two accounts with the same reset each get their own", async () => {
  const { check } = start();
  const b = (week: number) => reading(week, 10, { key: "B", label: "b@example.invalid" });
  assert.equal((await check(host(reading(80), b(50)))).length, 1);
  assert.equal((await check(host(reading(80), b(85)))).length, 1);
  assert.equal((await check(host(reading(96), b(97)))).length, 2);
  assert.equal((await check(host(reading(96), b(97)))).length, 0);
});

test("one that fails is tried again, and the others are not repeated", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "alerts-"));
  const titles: string[] = [];
  let broken = true;
  const alerts = new QuotaAlerts(dir, async ({ title }) => {
    if (broken && title.includes("Weekly")) throw new Error("gone");
    titles.push(title);
    return { status: "sent", notificationId: "n" };
  });
  await alerts.check(host(reading(81, 97)), HOUR, "en", NOW);
  broken = false;
  await alerts.check(host(reading(81, 97)), HOUR, "en", NOW);
  assert.deepEqual(titles, ["Claude · 5-hour: 97% used", "Claude · Weekly: 81% used"]);
});

test("old numbers are not news, and one that was not shown is said later", async () => {
  const { check, answer } = start();
  assert.deepEqual(await check(host(reading(90, 10, { age: HOUR }))), []);
  answer.status = "suppressed";
  assert.equal((await check(host(reading(90)))).length, 1);
  answer.status = "sent";
  assert.equal((await check(host(reading(90)))).length, 1);
  assert.equal((await check(host(reading(90)))).length, 0);
});

test("names the account only when there are several and the email may show", async () => {
  const bodyOf = async (own: HostReadings) => {
    const { alerts, sent } = start();
    await alerts.check(own, HOUR, "en", NOW);
    return sent[0]!.body;
  };
  const second = reading(10, 10, { key: "B", label: "b@example.invalid" });
  assert.doesNotMatch(await bodyOf(host(reading(90))), /@/);
  assert.match(await bodyOf(host(reading(90), second)), /a@example\.invalid/);
  assert.doesNotMatch(await bodyOf({ ...host(reading(90), second), showEmail: false }), /@/);
});
