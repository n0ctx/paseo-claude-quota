import assert from "node:assert/strict";
import { test } from "node:test";
import en from "../client/locales/en.ts";
import { longName, rowWindows, shortName, sourceNote } from "../client/labels.ts";
import { combine, replacedBy, type Reading, type SavedWindow } from "../shared/quota.ts";
import { viewQuota, type HostReadings } from "../shared/view.ts";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const DAY = 1440;
const ALL = { "claude-code": true, codex: true, pi: true };
const t = ((key: string, values: Record<string, unknown> = {}) =>
  String(key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], en)).replace(
    /{{(\w+)}}/g,
    (_match, name: string) => String(values[name]),
  )) as Parameters<typeof shortName>[1];

const five = (usedPct: number, observed: number, resets = 60): SavedWindow =>
  ({ id: "five_hour", durationSeconds: 18_000, scope: null, usedPct, resetsAt: at(resets), observedAt: at(observed), replaced: null });
const seven = (usedPct: number, observed: number, resets = 600): SavedWindow =>
  ({ id: "seven_day", durationSeconds: 604_800, scope: null, usedPct, resetsAt: at(resets), observedAt: at(observed), replaced: null });
const week = (usedPct: number, observed: number, resets = 6000): SavedWindow =>
  ({ id: "codex:10080", durationSeconds: 604_800, scope: null, usedPct, resetsAt: at(resets), observedAt: at(observed), replaced: null });

const base = { plan: null, windows: [], completeAt: null, limitReached: null, formatChanged: false };
const claude = (change: Partial<Reading>): Reading =>
  ({ ...base, subscription: "claude", harness: "claude-code", key: "A", label: "a", signedIn: true, ...change });
const codex = (change: Partial<Reading>): Reading =>
  ({ ...base, subscription: "chatgpt", harness: "codex", key: "X", label: "", plan: "ChatGPT Pro", signedIn: false, ...change });
const pi = (change: Partial<Reading>): Reading => codex({ harness: "pi", key: null, ...change });
const host = (...readings: Reading[]): HostReadings => ({ readings, harnesses: ALL, showEmail: true });
const only = (own: HostReadings, all: HostReadings[] = [own], now = NOW) => viewQuota(own, all, now)[0];
const used = (own: HostReadings, all?: HostReadings[], now?: number) =>
  only(own, all, now)?.accounts.map(({ windows }) => windows.map((w) => w.usedPct));

test("shows the newest reading of each limit across any number of hosts", () => {
  const own = host(claude({ label: "own", windows: [five(10, -300), seven(5, -3)] }));
  const second = host(claude({ label: "second", plan: "Claude Max", windows: [five(40, -2), seven(4, -200)] }));
  const third = host(claude({ windows: [five(30, -20)] }));
  const fourth = host(claude({ key: "B", windows: [five(99, 0)] }));
  const section = only(own, [third, own, second, fourth]);
  assert.equal(section?.accounts.length, 1);
  const [account] = section!.accounts;
  assert.deepEqual(account?.windows.map((w) => [w.usedPct, w.observedAt]), [[40, at(-2)], [5, at(-3)]]);
  assert.deepEqual([account?.collectedAt, account?.label, account?.plan], [at(-3), "own", "Claude Max"]);
  assert.deepEqual(used(second, [own, second, third]), [[40, 5]]);
  assert.deepEqual(used(host(claude({})), [second]), [[40, 4]]);
});

test("a limit the account lost stays gone, whichever copy still has it", () => {
  const before = claude({ windows: [five(80, -300, -10), seven(20, -300)], completeAt: at(-300) });
  const after = claude({ windows: [seven(25, -200)], completeAt: at(-200) });
  assert.deepEqual(used(host(before)), [[null, 20]], "a reset alone does not remove it");
  assert.deepEqual(used(host(before, after)), [[25]]);
  assert.deepEqual(used(host(before), [host(after)]), [[25]]);
  assert.deepEqual(used(host(after), [host(before)]), [[25]]);
  assert.deepEqual(used(host(before, after), undefined, NOW - 60 * 60_000), [[80, 25]], "it counts until it resets");
});

test("a limit that reset a week ago is not worth showing", () => {
  assert.deepEqual(used(host(claude({ windows: [seven(20, -9 * DAY, -7 * DAY + 1)] }))), [[null]]);
  assert.deepEqual(used(host(claude({ windows: [seven(20, -9 * DAY, -7 * DAY)] }))), [[]]);
});

test("warns about a changed format only when that host's numbers are shown", () => {
  const broken = host(claude({ windows: [five(10, -300)], formatChanged: true }));
  const healthy = host(claude({ windows: [five(40, -2)] }));
  const warns = (own: HostReadings, all: HostReadings[]) => only(own, all)?.accounts[0]?.formatChanged;
  assert.equal(warns(healthy, [broken]), false);
  assert.equal(warns(broken, [healthy]), false);
  assert.equal(warns(broken, []), true);
  assert.equal(warns(host(claude({})), [broken]), true);
});

test("a host without a Claude login shows accounts from other hosts", () => {
  const older = host(claude({ windows: [five(10, -60)] }));
  const newer = host(claude({ windows: [five(20, -30)] }));
  const other = host(claude({ key: "B", windows: [five(70, -1)] }));
  const section = only(host(), [older, newer, other, host(claude({ key: "C" }))]);
  assert.equal(section?.borrowed, true);
  assert.deepEqual(section?.accounts.map(({ key, windows }) => [key, windows[0]?.usedPct]), [["B", 70], ["A", 20]]);
  assert.equal(only(host()), undefined);
  // Signed out here, with its own last reading still open: the account appears once.
  const signedOut = host(claude({ signedIn: false, windows: [five(30, -10)] }));
  assert.deepEqual(used(signedOut, [older]), [[30]]);
  assert.equal(only(signedOut)?.current, null, "the sidebar does not speak for an account that is not in use");
  assert.deepEqual(only(older, [other])?.accounts.map(({ key }) => key), ["A"]);
});

test("an email hidden on any host with the account stays hidden elsewhere", () => {
  const shown = host(claude({ windows: [five(10, -60)] }));
  const hiding = (change: Partial<Reading>) => ({ ...host(claude(change)), showEmail: false });
  const label = (own: HostReadings, all: HostReadings[]) => only(own, all)?.accounts[0]?.label;
  for (const other of [hiding({ windows: [five(20, -30)] }), hiding({}), hiding({ signedIn: false })]) {
    assert.equal(label(host(), [shown, other]), "");
    assert.equal(label(shown, [other]), "a", "a host's own choice covers its own account");
  }
  assert.equal(label(host(), [shown, shown]), "a");
});

test("each subscription has its own section, and a harness that is off adds nothing", () => {
  const own = host(claude({ windows: [five(1, -1)] }), codex({ windows: [week(2, -1)] }), pi({ plan: "ChatGPT Plus", windows: [week(3, -1, 7000)] }));
  const seen = (harnesses: Partial<typeof ALL>) =>
    viewQuota({ ...own, harnesses: { ...ALL, ...harnesses } }, [own], NOW).map(({ subscription, accounts }) => [subscription, accounts.length]);
  assert.deepEqual(seen({}), [["claude", 1], ["chatgpt", 2]]);
  assert.deepEqual(seen({ pi: false }), [["claude", 1], ["chatgpt", 1]]);
  assert.deepEqual(seen({ "claude-code": false, codex: false }), [["chatgpt", 1]]);
  assert.deepEqual(seen({ "claude-code": false, codex: false, pi: false }), []);
});

test("Pi joins a Codex account only when both report the same reset", () => {
  const named = codex({ windows: [week(40, -300)] });
  const join = (change: Partial<Reading>) => only(host(named, pi({ windows: [week(55, -1, 6000.5)], ...change })))?.accounts;
  const [joined, ...rest] = join({})!;
  assert.deepEqual([rest.length, joined?.key, joined?.windows[0]?.usedPct, joined?.harnesses], [0, "X", 55, ["pi"]]);
  assert.equal(join({ windows: [week(55, -1, 6010)] })?.length, 2);
  assert.equal(join({ plan: "ChatGPT Plus" })?.length, 2);
  assert.equal(join({ windows: [week(0, -1)] })?.length, 2, "an unused limit has no start of its own");
});

test("an expired reading here does not hide numbers another host has now", () => {
  const here = host(pi({ windows: [week(30, -4 * DAY, -60)] }));
  const there = host(codex({ windows: [week(70, -1)] }));
  const section = only(here, [here, there]);
  assert.deepEqual([section?.borrowed, section?.accounts.map(({ windows }) => windows[0]?.usedPct)], [true, [70]]);
  assert.deepEqual(used(here), [[null]], "alone, it still says that it waits");
});

test("an old number written again does not beat a newer one from another host", () => {
  const again = codex({ windows: [{ ...week(20, -1), since: at(-180) }] });
  const real = codex({ windows: [week(80, -60)] });
  for (const readings of [[again, real], [real, again]]) assert.deepEqual(used(host(readings[0]!), [host(readings[1]!)]), [[80]]);
  const lowered = codex({ windows: [{ ...week(20, -1), since: at(-30) }] });
  for (const readings of [[lowered, real], [real, lowered]]) assert.deepEqual(used(host(...readings)), [[20]], "the vendor can lower it");
  const next = codex({ windows: [{ ...week(20, -1, 9000), since: at(-180) }] });
  assert.deepEqual(used(host(real, next)), [[20]], "another period");
});

test("the ChatGPT row follows the account used last, and prefers this host", () => {
  const stale = codex({ windows: [week(40, -5 * DAY)] });
  const fresh = pi({ windows: [week(95, -1, 7000)] });
  assert.equal(only(host(stale, fresh))?.current?.windows[0]?.usedPct, 95);
  const elsewhere = host(codex({ key: "Y", windows: [week(70, 0, 5000)] }));
  assert.equal(only(host(stale), [elsewhere])?.current?.key, "X");
  assert.deepEqual([only(host(), [elsewhere])?.current?.key, only(host(), [elsewhere])?.borrowed], ["Y", true]);
  // Two hosts can both have a Pi whose account is unknown. They may differ, so they stay apart.
  assert.equal(only(host(pi({ windows: [week(1, -1, 7000)] })), [host(pi({ windows: [week(2, 0, 8000)] }))])?.current?.windows[0]?.usedPct, 1);
});

test("a refusal shows until its reset or until numbers come again", () => {
  const limit = (at_: number, resets: number | null) => ({ at: at(at_), resetsAt: resets === null ? null : at(resets) });
  const active = (...readings: [Reading, ...Reading[]]) => combine("x", readings, NOW).limitReached !== null;
  assert.equal(active(codex({ windows: [week(90, -60)], limitReached: limit(-5, null) })), true);
  assert.equal(active(codex({ limitReached: limit(-5, -1) })), false);
  assert.equal(active(codex({ limitReached: limit(-8 * DAY, null) })), false);
  assert.equal(active(codex({ limitReached: limit(-5, null) }), codex({ windows: [week(10, -1)] })), false);
  assert.equal(only(host(codex({ limitReached: limit(-5, null) })))?.accounts.length, 1, "it shows without a percentage");
});

test("says when a vendor ended a period early", () => {
  const WEEK = 7 * DAY;
  const early = (window: SavedWindow, key: string | null = "X") =>
    combine("x", [codex({ key, windows: [window] })], NOW).windows[0]?.resetEarlyAt ?? null;
  const next = week(7, -1, WEEK - 60);
  const replaced = (usedPct: number, resets: number) => ({ usedPct, resetsAt: at(resets) });
  assert.equal(early({ ...next, replaced: replaced(67, 2000) }), at(-60));
  assert.equal(early({ ...next, replaced: replaced(67, -60) }), null, "the next period starts where the last one ends");
  assert.equal(early({ ...next, replaced: replaced(67, WEEK) }), null, "a reset that moved forward cut nothing short");
  assert.equal(early({ ...next, replaced: replaced(67, 2000) }, null), null, "it could be another account");
  assert.equal(early(next), null);
  const byPi = pi({ windows: [{ ...week(9, 0, WEEK - 60), replaced: replaced(67, 2000) }] });
  const joined = (...windows: SavedWindow[]) => combine("x", [codex({ windows }), byPi], NOW).windows[0]?.resetEarlyAt;
  assert.equal(joined(next), null, "Pi may have changed accounts");
  assert.equal(joined({ ...next, replaced: replaced(67, 2000) }), at(-60), "Codex knows, though Pi has the newest number");
  // An unused limit reports a later reset each time, which is not a new period.
  const first = week(67, -500, 2000);
  const unused = { ...week(0, -30, WEEK - 30), replaced: replacedBy(first, week(0, -30, WEEK - 30)) };
  assert.deepEqual(unused.replaced, replaced(67, 2000));
  assert.deepEqual(replacedBy(unused, next), replaced(67, 2000));
  assert.equal(replacedBy(week(0, -30, 100), next), null);
  assert.equal(replacedBy(week(5, -30, WEEK - 60.5), next), null);
});

test("names limits of any length, and keeps the sidebar to two", () => {
  const month = { ...week(1, -1), id: "x", durationSeconds: 30 * 86_400 };
  const fable = { ...seven(100, -1), id: "seven_day_fable", scope: "Fable" };
  const { windows } = combine("a", [claude({ windows: [month, fable, seven(1, -1), five(1, -1)] })], NOW);
  assert.deepEqual(windows.map((w) => longName(w, t)), ["5-hour", "Weekly", "30-day", "Fable · Weekly"]);
  assert.deepEqual(windows.map((w) => shortName(w, t)), ["5h", "wk", "30d", "wk"]);
  assert.deepEqual((["both", "shortest", "longest"] as const).map((c) => rowWindows(windows, c).map((w) => shortName(w, t))), [["5h", "30d"], ["5h"], ["30d"]]);
  const weekly = combine("a", [claude({ windows: [seven(1, -1)] })], NOW).windows;
  assert.deepEqual((["both", "shortest", "longest"] as const).map((c) => rowWindows(weekly, c).length), [1, 1, 1]);
  assert.equal(longName({ ...windows[0]!, durationSeconds: null, scope: null }, t), "five_hour");
  const [known] = only(host(codex({ windows: [week(1, -1)] })))!.accounts;
  assert.equal(sourceNote(known!, t), "From Codex");
  assert.match(sourceNote({ ...known!, key: null, harnesses: ["pi"] }, t)!, /account unknown/);
});
