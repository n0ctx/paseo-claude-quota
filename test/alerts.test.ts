import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { QuotaAlerts } from "../server/alerts.ts";
import { displaySettings } from "../shared/settings.ts";
import type { Reading } from "../shared/quota.ts";
import { hasOnlyLongLimits, type HostReadings } from "../shared/view.ts";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();
const DAY = 24 * HOUR;

function reading(week: number, five = 10, change: { weekReset?: number; fiveReset?: number; age?: number; key?: string; label?: string } = {}): Reading {
  const { weekReset = NOW + 2 * DAY, fiveReset = NOW + HOUR, age = 0, key = "A", label = "a@example.invalid" } = change;
  const window = (id: string, durationSeconds: number, usedPct: number, resetsAt: number) =>
    ({ id, durationSeconds, scope: null, usedPct, resetsAt: iso(resetsAt), observedAt: iso(NOW - age), replaced: null });
  return {
    subscription: "claude", harness: "claude-code", key, label, plan: "Claude Max", completeAt: null, limitReached: null, formatChanged: false, signedIn: true,
    windows: [window("five_hour", 18_000, five, fiveReset), window("seven_day", 604_800, week, weekReset)],
  };
}
const host = (...readings: Reading[]): HostReadings => ({ readings, harnesses: { "claude-code": true, codex: true, pi: true }, showEmail: true });

type Choices = { percent?: object; reset?: object; pace?: object };
const choose = ({ percent = {}, reset = {}, pace = {} }: Choices = {}) =>
  displaySettings.schema.parse({ alerts: { percent, reset: { on: false, ...reset }, pace: { on: false, ...pace } } });

function start(choices: Choices = {}, dir = mkdtempSync(path.join(tmpdir(), "alerts-"))) {
  const sent: PluginNotificationSendInput[] = [];
  const answer: { status: PluginNotificationSendResult["status"] } = { status: "sent" };
  const alerts = new QuotaAlerts(dir, async (input) => {
    assert.equal(input.key, undefined, "Paseo would drop the next one if it came within a minute");
    sent.push(input);
    return answer as PluginNotificationSendResult;
  });
  const check = async (own: HostReadings, now = NOW, next = choices) => {
    await alerts.check(own, choose(next), "en", now);
    return sent.splice(0).map(({ title }) => title);
  };
  return { dir, alerts, sent, answer, check };
}

test("says a share once per period, also after a restart", async () => {
  const a = start();
  assert.deepEqual(await a.check(host(reading(79))), []);
  assert.deepEqual(await a.check(host(reading(80))), ["Claude · Weekly: 80% used"]);
  assert.deepEqual(await a.check(host(reading(86))), []);
  const b = start({}, a.dir);
  assert.deepEqual(await b.check(host(reading(100))), []);
  assert.deepEqual(await b.check(host(reading(82, 10, { weekReset: NOW + 3 * DAY }))), ["Claude · Weekly: 82% used"], "a new period");
});

test("each length has a share and a switch of its own, under one for both", async () => {
  const percent = { short: { at: 30 }, long: { at: 95 } };
  assert.deepEqual(await start({ percent }).check(host(reading(90, 30))), ["Claude · 5-hour: 30% used"]);
  assert.deepEqual(await start({ percent: { short: { at: 30, on: false }, long: { at: 1 } } }).check(host(reading(1, 30))), ["Claude · Weekly: 1% used"]);
  assert.deepEqual(await start({ percent: { ...percent, on: false } }).check(host(reading(99, 99))), []);
});

test("a share that is moved up is said again when it is reached, and one moved down is not", async () => {
  const { check } = start();
  const at = (value: number) => ({ percent: { long: { at: value } } });
  assert.equal((await check(host(reading(85)))).length, 1);
  assert.equal((await check(host(reading(85)), NOW, at(50))).length, 0);
  assert.equal((await check(host(reading(85)), NOW, at(90))).length, 0);
  assert.equal((await check(host(reading(91)), NOW, at(90))).length, 1);
});

/** Weekly, with half of the period over at NOW. */
const half = (week: number, change = {}) => host(reading(week, 0, { weekReset: NOW + 3.5 * DAY, ...change }));

test("says each time use gets ahead of the line", async () => {
  const pace = { percent: { on: false }, pace: { on: true } };
  const a = start(pace);
  const title = ["Claude · Weekly: ahead of an even pace"];
  assert.deepEqual(await a.check(half(50)), []);
  assert.deepEqual(await a.check(half(51)), [], "a whole percent is within rounding");
  assert.deepEqual(await a.check(half(53)), title);
  assert.deepEqual(await a.check(half(60)), []);
  // 60% is even 0.7 days later. Nothing new was used until then.
  const later = NOW + 0.8 * DAY;
  assert.deepEqual(await a.check(half(60), later), []);
  assert.deepEqual(await a.check(half(65, { age: -0.8 * DAY }), later), title, "it fell back in between");
  // Paseo was closed while the line went past.
  const b = start(pace, a.dir);
  const last = NOW + 2 * DAY;
  assert.deepEqual(await b.check(half(85, { age: -2 * DAY }), last), title);
  assert.deepEqual(await b.check(half(86, { age: -2 * DAY }), last), []);
});

test("the pace has a switch for each length, and the first tenth of a period does not count", async () => {
  const both = { percent: { on: false }, pace: { on: true, short: true } };
  // Four fifths of the 5 hours are over.
  assert.deepEqual(await start(both).check(host(reading(10, 90))), ["Claude · 5-hour: ahead of an even pace"]);
  assert.deepEqual(await start({ ...both, pace: { on: true } }).check(host(reading(10, 90))), [], "off for short limits at first");
  assert.deepEqual(await start({ ...both, pace: { on: true, long: false } }).check(half(90)), []);
  assert.deepEqual(await start({ ...both, pace: { ...both.pace, on: false } }).check(half(90)), []);
  assert.deepEqual(await start(both).check(host(reading(9, 10, { weekReset: NOW + 6.5 * DAY }))), []);
});

test("a share and the pace at once are one notification", async () => {
  const { alerts, sent, check } = start({ pace: { on: true } });
  await alerts.check(half(85), choose({ pace: { on: true } }), "en", NOW);
  assert.deepEqual(sent.splice(0).map(({ title }) => title), ["Claude · Weekly: 85% used"]);
  assert.deepEqual(await check(half(86)), []);
});

const resets = { percent: { on: false }, reset: { on: true } };

test("says when a limit resets, from the time alone and once", async () => {
  const a = start(resets);
  const own = host(reading(40, 30));
  assert.deepEqual(await a.check(own), []);
  assert.deepEqual(await a.check(own, NOW + HOUR - 1000), []);
  assert.deepEqual(await a.check(own, NOW + HOUR + 1000), ["Claude · 5-hour: limit reset"]);
  assert.deepEqual(await start(resets, a.dir).check(own, NOW + HOUR + 60_000), []);
  assert.deepEqual(await a.check(own, NOW + 2 * DAY + 5 * HOUR), ["Claude · Weekly: limit reset"], "the computer was asleep");
  assert.deepEqual(await a.check(own, NOW + 2 * DAY + 6 * HOUR), []);
});

test("a reset is not said when it is off, unused, long ago or no longer a limit", async () => {
  const after = async (choices: Choices, first: Reading, then = first, at = NOW + HOUR + 1000) => {
    const { check } = start(choices);
    await check(host(first));
    return check(host(then), at);
  };
  assert.deepEqual(await after({ ...resets, reset: { on: false } }, reading(40, 30)), []);
  assert.deepEqual(await after({ ...resets, reset: { on: true, short: false } }, reading(40, 30)), []);
  assert.deepEqual(await after(resets, reading(40, 0)), []);
  assert.deepEqual(await after(resets, reading(40, 30), reading(40, 30), NOW + 3 * HOUR), []);
  const weekly = reading(40, 30, { age: -HOUR });
  weekly.windows.shift();
  weekly.completeAt = weekly.windows[0]!.observedAt;
  assert.deepEqual(await after(resets, reading(40, 30), weekly), []);
});

test("a reset time that moves by a second is still one reset", async () => {
  const { check } = start(resets);
  const own = host(reading(40, 30));
  const moved = host(reading(40, 31, { fiveReset: NOW + HOUR + 1000 }));
  await check(own);
  assert.deepEqual(await check(moved, NOW + HOUR + 500), []);
  assert.deepEqual(await check(moved, NOW + HOUR + 1500), ["Claude · 5-hour: limit reset"]);
  assert.deepEqual(await check(own, NOW + HOUR + 2000), []);
});

test("a reset that was not shown is tried again", async () => {
  const { check, answer } = start(resets);
  const own = host(reading(40, 30));
  await check(own);
  answer.status = "suppressed";
  assert.equal((await check(own, NOW + HOUR + 1000)).length, 1);
  answer.status = "sent";
  assert.equal((await check(own, NOW + HOUR + 31_000)).length, 1);
  assert.equal((await check(own, NOW + HOUR + 61_000)).length, 0);
});

test("a reset that was not shown is not lost to the numbers of the next period", async () => {
  const { check, answer } = start(resets);
  await check(host(reading(40, 30)));
  const next = host(reading(40, 5, { fiveReset: NOW + 6 * HOUR, age: -HOUR - 2000 }));
  answer.status = "rate_limited";
  assert.equal((await check(next, NOW + HOUR + 3000)).length, 1);
  answer.status = "sent";
  assert.deepEqual(await check(next, NOW + HOUR + 33_000), ["Claude · 5-hour: limit reset"]);
  assert.deepEqual(await check(next, NOW + 6 * HOUR + 1000), ["Claude · 5-hour: limit reset"], "the next period is followed again");
});

test("a short limit on one model stays quiet, because its switches can be hidden", async () => {
  const own = reading(10, 95);
  own.windows[0]!.scope = "Spark";
  assert.deepEqual(await start().check(host(own)), []);
  assert.equal(hasOnlyLongLimits(host(own), NOW), true);
  assert.equal(hasOnlyLongLimits(host(reading(10)), NOW), false);
  assert.equal(hasOnlyLongLimits(host(), NOW), false, "nothing is known yet");
});

test("both languages are complete sentences", async () => {
  const all = { pace: { on: true, short: true }, reset: { on: true } };
  for (const [locale, used, pace, reset] of [
    ["en", "Claude · 5-hour: used up", "Claude · Weekly: ahead of an even pace", "Claude · 5-hour: limit reset"],
    ["zh-CN", "Claude · 5 小时额度已用完", "Claude · 每周额度用得偏快", "Claude · 5 小时额度已重置"],
    ["fr", "Claude · 5-hour: used up", "Claude · Weekly: ahead of an even pace", "Claude · 5-hour: limit reset"],
  ] as const) {
    const { alerts, sent } = start();
    const own = host(reading(60, 100, { weekReset: NOW + 3.5 * DAY }));
    await alerts.check(own, choose(all), locale, NOW);
    await alerts.check(own, choose(all), locale, NOW + HOUR);
    assert.deepEqual(sent.map(({ title }) => title), [used, pace, reset]);
    for (const { body } of sent) {
      assert.match(body, /[.。]$/);
      assert.doesNotMatch(body, /undefined|{{|Invalid|NaN/);
    }
    assert.match(sent[1]!.body, locale === "zh-CN" ? /^已用 60%，匀速应为 50%。.+ 左右会用完。.+ 重置。$/ : /^60% used\. An even pace would be 50%\. Likely to run out around .+\. Resets .+\.$/);
  }
});

test("an account that gets its name later is not news", async () => {
  const { check } = start();
  const chatgpt = (change: Partial<Reading>): Reading => ({ ...reading(85), subscription: "chatgpt", harness: "pi", key: null, plan: "ChatGPT Pro", ...change });
  assert.deepEqual(await check(host(chatgpt({}))), ["ChatGPT · Weekly: 85% used"]);
  assert.deepEqual(await check(host(chatgpt({ userKey: "u" }))), []);
  const named = host(chatgpt({ harness: "codex", key: "k", userKey: "u" }));
  assert.deepEqual(await check(named), []);
  assert.deepEqual(await check(named, NOW + HOUR, resets), ["ChatGPT · 5-hour: limit reset"], "once, not for each name");
});

test("two accounts with the same reset each get their own", async () => {
  const { check } = start();
  const b = (week: number) => reading(week, 10, { key: "B", label: "b@example.invalid" });
  assert.equal((await check(host(reading(80), b(50)))).length, 1);
  assert.equal((await check(host(reading(80), b(85)))).length, 1);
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
  await alerts.check(host(reading(81, 97)), choose(), "en", NOW);
  broken = false;
  await alerts.check(host(reading(81, 97)), choose(), "en", NOW);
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
    await alerts.check(own, choose(), "en", NOW);
    return sent[0]!.body;
  };
  const second = reading(10, 10, { key: "B", label: "b@example.invalid" });
  assert.doesNotMatch(await bodyOf(host(reading(90))), /@/);
  assert.match(await bodyOf(host(reading(90), second)), /a@example\.invalid/);
  assert.doesNotMatch(await bodyOf({ ...host(reading(90), second), showEmail: false }), /@/);
});

test("a number that Codex wrote again after an early reset brings no alert", async () => {
  const own = (usedPct: number, resetsAt: number, seenAt: number, since = seenAt, harness: Reading["harness"] = "codex"): Reading => ({
    ...reading(0), subscription: "chatgpt", harness, key: harness === "pi" ? null : "X", userKey: "u", label: "", plan: "ChatGPT Pro", signedIn: false,
    windows: [{ id: "codex:10080", durationSeconds: 604_800, scope: null, usedPct, resetsAt: iso(resetsAt), observedAt: iso(seenAt), since: iso(since), replaced: null }],
  });
  const [oldReset, newReset, first] = [NOW + 2 * HOUR, NOW + 7 * DAY - HOUR, NOW - 5 * HOUR];
  const { check } = start({ reset: { on: true } });
  assert.deepEqual(await check(host(own(85, oldReset, first)), first), ["ChatGPT · Weekly: 85% used"]);
  const pi = own(3, newReset, NOW - HOUR / 2, undefined, "pi");
  assert.deepEqual(await check(host(own(85, oldReset, first), pi), NOW - HOUR / 2), []);
  const again = host(own(85, oldReset, NOW, first), pi);
  assert.deepEqual(await check(again), [], "it was said before");
  assert.deepEqual(await check(again, oldReset + 1000), [], "that period was over before");
});

test("a period that was cut short brings no alert from an old reading without an account", async () => {
  const week = (usedPct: number, resetsAt: number, age: number, replaced: { usedPct: number; resetsAt: string } | null = null) =>
    ({ id: "codex:10080", durationSeconds: 604_800, scope: null, usedPct, resetsAt: iso(resetsAt), observedAt: iso(NOW - age), replaced });
  const chatgpt = (change: Partial<Reading>): Reading => ({ ...reading(0), subscription: "chatgpt", harness: "codex", key: "X", label: "", plan: "ChatGPT Pro", signedIn: false, ...change });
  const old = chatgpt({ harness: "pi", key: null, windows: [week(12, NOW + HOUR, DAY)] });
  const own = host(old, chatgpt({ windows: [week(3, NOW + 7 * DAY - HOUR, 0, { usedPct: 14, resetsAt: iso(NOW + HOUR) })] }));
  const { check } = start({ percent: { on: false }, reset: { on: true } });
  assert.deepEqual(await check(host(old), NOW - HOUR), [], "seen before the account is known");
  assert.deepEqual(await check(own), []);
  assert.deepEqual(await check(own, NOW + HOUR + 1000), [], "the limit was already reset");
});
