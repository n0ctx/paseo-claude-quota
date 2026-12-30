import assert from "node:assert/strict";
import { test } from "node:test";
import en from "../shared/locales/en.ts";
import { forecastNote, longName, rowWindows, shortName, sourceParts, spentScopes } from "../shared/labels.ts";
import { combine, forecast, replacedBy, timeShare, type Reading, type SavedWindow } from "../shared/quota.ts";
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
});

const accounts = (own: HostReadings, all?: HostReadings[], pinned?: Parameters<typeof viewQuota>[3]) => viewQuota(own, all ?? [own], NOW, pinned)[0]?.accounts ?? [];

test("a user ID joins Pi to the user's only account, and never to another user's", () => {
  const named = codex({ userKey: "u", windows: [week(40, -300)] });
  const inferred = (...readings: Reading[]) => accounts(host(...readings)).map(({ id, sources }) => [id, sources[0]?.inferred]);
  assert.deepEqual(inferred(named, pi({ userKey: "u", windows: [week(55, -1, 7 * DAY - 100)] })), [["chatgpt:X", false]], "a week that Codex has not seen yet");
  assert.deepEqual(inferred(named, pi({ windows: [week(55, -1)] })), [["chatgpt:X", true]]);
  assert.deepEqual(inferred(named, pi({ userKey: "v", windows: [week(55, -1)] })), [["chatgpt:user:v", false], ["chatgpt:X", false]], "the same reset does not join two people");
  // One person with two workspaces: only the reset time tells them apart.
  const second = codex({ key: "Y", userKey: "u", windows: [week(10, -200, 3000)] });
  assert.deepEqual(inferred(named, second, pi({ userKey: "u", windows: [week(12, -1, 3000)] })), [["chatgpt:Y", true], ["chatgpt:X", false]]);
  assert.equal(inferred(named, second, pi({ userKey: "u", windows: [week(12, -1, 9000)] }))[0]?.[0], "chatgpt:user:u");
  // Codex from an older version, on another host, does not name the user.
  assert.deepEqual(inferred(codex({ windows: [week(40, -300)] }), pi({ userKey: "u", windows: [week(55, -1)] })), [["chatgpt:X", true]]);
});

test("a number that Codex wrote again does not hide a newer period", () => {
  const repeated = (usedPct: number, observed: number, first: number, resets: number): SavedWindow => ({ ...week(usedPct, observed, resets), since: at(first) });
  const shown = (a: SavedWindow, b: SavedWindow, now = NOW) => {
    const readings = [codex({ userKey: "u", windows: [a] }), pi({ userKey: "u", windows: [b] })] as const;
    const [one, other] = [combine("a", [...readings], now), combine("a", [readings[1], readings[0]], now)];
    assert.deepEqual(one.windows, other.windows, "in any order");
    return [one.windows[0]?.usedPct, one.collectedAt];
  };
  const early = week(3, -30, 7 * DAY - 60);
  assert.deepEqual(shown(repeated(14, -1, -300, 5000), early), [3, at(-30)], "after an early reset");
  assert.deepEqual(shown(repeated(14, -1, -300, -60), early), [3, at(-30)], "after a normal one");
  assert.deepEqual(shown(repeated(14, -1, -300, 5000), week(0, -30, 7 * DAY - 30)), [0, at(-30)], "not used yet");
  assert.deepEqual(shown(repeated(10, -1, -300, 5000), week(15, -60, 5000)), [15, at(-60)], "in one period");
  // Numbers that are new since, and a repeat of the newer period itself.
  assert.deepEqual(shown(repeated(14, -1, -1, 5000), early), [14, at(-1)], "a reset that the vendor moved forward");
  assert.deepEqual(shown(repeated(14, -1, -20, 5000), early), [14, at(-1)], "also when it is written again");
  assert.deepEqual(shown(repeated(3, -1, -50, 7 * DAY - 60), week(14, -30, 5000)), [3, at(-1)], "a late number of the old period");
  assert.deepEqual(shown(week(14, -1, 5000), early), [14, at(-1)], "nothing says that it is old");
  // The vendor moved the reset forward, and another host still writes the number from before.
  const [moved, old] = [repeated(2, -30, -240, 3000), repeated(16, -60, -1200, 4500)];
  assert.deepEqual(shown(moved, old), [2, at(-30)]);
  const three = [moved, old, week(17, -500, 4500)].map((window) => codex({ windows: [window] }));
  for (const [a, b, c] of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as const) {
    assert.equal(combine("a", [three[a]!, three[b]!, three[c]!], NOW).windows[0]?.usedPct, 2, "in any order");
  }
});

/** A week that began an hour ago, after the vendor cut one short that would have ended at 2000. */
const early = (usedPct: number, observed: number, resets = 7 * DAY - 60, replaced = { usedPct: 14, resetsAt: at(2000) }): SavedWindow =>
  ({ ...week(usedPct, observed, resets), replaced });
const mini = (window: SavedWindow): SavedWindow => ({ ...window, id: "codex_mini:10080", scope: "Codex Mini" });
/** Each account with its numbers, and those of its harnesses that gave one. */
const shape = (own: HostReadings, all?: HostReadings[]) =>
  accounts(own, all).map(({ id, windows, harnesses }) => [id, windows.map((w) => w.usedPct), harnesses]);

test("a reading from a period that was cut short joins its account, and never counts over the new one", () => {
  const named = codex({ windows: [early(3, -50)], completeAt: at(-50) });
  const alone = [["chatgpt:X", [3], ["codex"]]];
  // Up to half an hour into the new period, a reply can still bring the old number, after the new one was seen.
  for (const observed of [-DAY, -61, -55, -31]) {
    const old = pi({ windows: [week(12, observed, 2000.01)], completeAt: at(observed), limitReached: { at: at(observed), resetsAt: at(2000) } });
    for (const readings of [[named, old], [old, named]]) {
      const [account, ...rest] = accounts(host(...readings));
      assert.deepEqual([account?.id, account?.windows.map((w) => w.usedPct), rest.length], ["chatgpt:X", [3], 0], `${observed}`);
      assert.deepEqual([account?.collectedAt, account?.sources.length, account?.limitReached], [at(-50), 1, null]);
      assert.deepEqual(account?.reportedAt, { codex: NOW - 50 * 60_000, pi: Date.parse(at(observed)) }, "a Pi session still finds its account");
    }
    assert.deepEqual(shape(host(old), [host(old), host(named)]), alone, "from another host");
    assert.deepEqual(shape(host(named), [host(named), host(old)]), alone);
    // A host that last saw the account in the old period does not bring it back.
    const behind = codex({ windows: [week(13, -2 * DAY, 2000)] });
    assert.deepEqual(shape(host(behind, old), [host(behind, old), host(named)]), alone);
  }
  assert.deepEqual(shape(host(codex({ windows: [early(0, -1)] }), pi({ windows: [week(12, -DAY, 2000)] }))), [["chatgpt:X", [0], ["codex"]]], "nothing used since");
});

test("a second account of one person stays apart, also while no harness has named it", () => {
  const named = codex({ userKey: "u", windows: [week(3, -60, 5000)] });
  const ids = (...windows: SavedWindow[]) => shape(host(named, pi({ userKey: "u", windows }))).map(([id, used]) => [id, used]);
  assert.deepEqual(ids(week(55, -5, 2000), mini(week(80, -5, 3000))), [["chatgpt:user:u", [55, 80]], ["chatgpt:X", [3]]]);
  assert.deepEqual(ids(week(55, -5, 2000), mini(week(80, -9, 3000))), [["chatgpt:user:u", [55, 80]], ["chatgpt:X", [3]]], "so nothing says whose the limit on one model is");
  // The same account: before, in, and after the week that Codex saw.
  for (const [used, observed, resets] of [[90, -8 * DAY, 5000 - 8 * DAY], [4, -5, 5000], [1, -5, 7 * DAY - 30], [0, -5, 7 * DAY - 5]] as const) {
    assert.deepEqual(ids(week(used, observed, resets), mini(week(80, -9, 3000))).map(([id]) => id), ["chatgpt:X"], `${resets}`);
  }
  // Without use a limit has no period, and a number that Codex wrote again is as old as it was.
  const pair = (first: SavedWindow, second: SavedWindow) => accounts(host(codex({ userKey: "u", windows: [first] }), pi({ userKey: "u", windows: [second] }))).length;
  assert.equal(pair(week(0, -60, 5000), week(55, -5, 2000)), 1);
  assert.equal(pair({ ...week(60, -5, 5000), since: at(-3 * DAY) }, week(4, -20, 6 * DAY)), 1);
  assert.equal(pair(week(60, -5, 5000), week(4, -20, 6 * DAY)), 2);
});

test("an old reading does not come back when the period that was cut short would have ended", () => {
  const named = codex({ windows: [early(3, -50)] });
  const old = [week(12, -DAY, 2000)];
  const refused = { at: at(-DAY), resetsAt: null };
  for (const change of [{ windows: [...old, mini(week(80, -DAY, 5000))] }, { windows: old, limitReached: refused }]) {
    const own = host(named, pi(change));
    const later = viewQuota(own, [own], NOW + 2001 * 60_000)[0]?.accounts ?? [];
    assert.deepEqual(later.map(({ id, windows, limitReached }) => [id, windows.map((w) => w.usedPct), limitReached]), [["chatgpt:X", [3], null]]);
  }
});

test("a late reply that names the user does not bring back the period that was cut short", () => {
  const named = codex({ userKey: "u", windows: [early(3, -55)] });
  assert.deepEqual(shape(host(named, pi({ userKey: "u", windows: [week(12, -50, 2000)] }))), [["chatgpt:X", [3], ["codex"]]]);
  assert.deepEqual(shape(host(named, pi({ userKey: "u", windows: [week(5, -50, 7 * DAY - 60)] }))), [["chatgpt:X", [5], ["pi"]]], "the new period");
  // In the old period for longer than a reply lasts, so it is another account of the same person.
  assert.deepEqual(shape(host(named, pi({ userKey: "u", windows: [week(12, -20, 2000)] }))), [["chatgpt:user:u", [12], ["pi"]], ["chatgpt:X", [3], ["codex"]]]);
});

test("a limit left from before a switch of accounts does not bring the other account's numbers along", () => {
  const named = codex({ windows: [early(3, -5), mini(early(10, -5))] });
  const second = codex({ key: "Y", userKey: "w", windows: [week(50, -20, 4000)] });
  for (const now of [NOW, NOW + 2001 * 60_000]) {
    const seen = (...readings: Reading[]) => {
      const own = host(...readings, pi({ windows: [week(55, -10, 4000), mini(week(80, -DAY, 2000))] }));
      return (viewQuota(own, [own], now)[0]?.accounts ?? []).map(({ id, windows }) => [id, windows[0]?.usedPct]);
    };
    assert.deepEqual(seen(named), [["chatgpt:X", 3], ["chatgpt:pi:0", 55]]);
    assert.deepEqual(seen(named, second), [["chatgpt:X", 3], ["chatgpt:Y", 55]]);
  }
});

test("a refusal in the new period counts, also next to numbers from the one that was cut short", () => {
  const refused = (observed: number, resets: number | null) => {
    const limitReached = { at: at(observed), resetsAt: resets === null ? null : at(resets) };
    const readings = [codex({ userKey: "u", windows: [early(3, -55)] }), pi({ userKey: "u", windows: [week(12, -DAY, 2000)], limitReached })];
    return accounts(host(...readings)).map((account) => account.limitReached !== null);
  };
  assert.deepEqual(refused(-50, 250), [true]);
  assert.deepEqual(refused(-50, 2000), [false], "it names the old reset");
  assert.deepEqual(refused(-20, null), [true]);
  assert.deepEqual(refused(-70, 230), [false], "from before the reset");
});

test("a reading that may be from another account than the one with the cut period stays separate", () => {
  const old = (change: Partial<Reading> = {}, window: SavedWindow = week(12, -DAY, 2000)) => pi({ windows: [window], ...change });
  const count = (...readings: Reading[]) => accounts(host(...readings)).length;
  const named = codex({ userKey: "u", windows: [early(3, -1)] });
  assert.equal(count(named, old()), 1);
  assert.equal(count(named, old({ userKey: "v" })), 2, "another user");
  assert.equal(count(named, old({ plan: "ChatGPT Plus" })), 2);
  assert.equal(count(named, old({ plan: null })), 2);
  assert.equal(count(named, old({}, week(12, -DAY, 2010))), 2, "another reset");
  assert.equal(count(named, old({}, week(0, -DAY, 2000))), 2, "an unused limit has no period");
  assert.equal(count(named, old({}, mini(week(12, -DAY, 2000)))), 2, "another limit");
  assert.equal(count(named, old({}, week(12, -29, 2000))), 2, "still in the old period long after the account left it");
  assert.equal(count(codex({ windows: [early(3, -1, 7 * DAY - 60, { usedPct: 0, resetsAt: at(2000) })] }), old()), 2);
  assert.equal(count(codex({ windows: [week(3, -1, 7 * DAY - 60)] }), old()), 2, "nothing says what was before");
  assert.equal(count(codex({ windows: [early(3, -1, 1500)] }), old()), 2, "a period that ends sooner did not replace it");
  // Both accounts were, or are, in a period that ends then.
  const second = codex({ key: "Y", userKey: "w", windows: [early(5, -2)] });
  const current = codex({ key: "Y", userKey: "w", windows: [week(40, -2, 2000)] });
  for (const other of [second, current]) {
    for (const readings of [[named, other, old()], [other, old(), named]]) {
      assert.deepEqual(shape(host(...readings)).map(([id]) => id).sort(), ["chatgpt:X", "chatgpt:Y", `chatgpt:pi:0`]);
    }
  }
  // One person with two workspaces, of which only one was in that period.
  const workspace = codex({ key: "Y", userKey: "u", windows: [week(40, -2, 3000)] });
  assert.deepEqual(shape(host(named, workspace, old({ userKey: "u" }))).map(([id]) => id), ["chatgpt:X", "chatgpt:Y"]);
});

test("a limit on one model outlives a cut period only as far as that is known", () => {
  const seen = (named: SavedWindow[], ...old: SavedWindow[]) => shape(host(codex({ windows: named }), pi({ windows: old })));
  const [plan, before] = [early(3, -50), week(12, -DAY, 2000)];
  assert.deepEqual(seen([plan], before, mini(week(80, -DAY, 5000))), [["chatgpt:X", [3], ["codex"]]], "from before, so it may be over");
  assert.deepEqual(seen([plan], before, mini(week(4, -5, 9000))), [["chatgpt:X", [3], ["codex"]], ["chatgpt:pi:0", [4], ["pi"]]], "from another reply, so it can be another account's");
  assert.deepEqual(seen([plan, mini(week(70, -2 * DAY, 5000))], before, mini(week(80, -DAY, 5000))), [["chatgpt:X", [3, 80], ["codex", "pi"]]], "still in the same period");
  // Only the limit on the model was cut short.
  assert.deepEqual(seen([week(20, -2 * DAY), mini(plan)], week(30, -DAY), mini(week(12, -40, 2000))), [["chatgpt:X", [30, 3], ["codex", "pi"]]]);
  assert.deepEqual(seen([mini(plan)], mini(before)), [["chatgpt:X", [3], ["codex"]]]);
});

test("a pinned account stays first, also once its account is known", () => {
  const old = codex({ windows: [week(40, -300)] });
  const recent = codex({ key: "Y", windows: [week(5, -1, 3000)] });
  const ids = (id: string | null, ...readings: Reading[]) => accounts(host(...readings), undefined, { chatgpt: id === null ? null : { id, userKey: "u" } }).map(({ id }) => id);
  assert.deepEqual(ids(null, old, recent), ["chatgpt:Y", "chatgpt:X"]);
  assert.deepEqual(ids("chatgpt:X", old, recent), ["chatgpt:X", "chatgpt:Y"]);
  assert.deepEqual(ids("chatgpt:gone", old, recent), ["chatgpt:Y", "chatgpt:X"], "an account that is gone leaves the choice open");
  assert.deepEqual(ids("chatgpt:user:u", { ...old, userKey: "u" }, recent), ["chatgpt:X", "chatgpt:Y"]);
  assert.equal(viewQuota(host(old, recent), [], NOW, { chatgpt: { id: "chatgpt:X", userKey: null } })[0]?.current?.key, "X", "the sidebar follows");
  // Codex's files are too old to count, so only the user is known again.
  assert.deepEqual(ids("chatgpt:X", recent, pi({ userKey: "u", windows: [week(40, -300)] })), ["chatgpt:user:u", "chatgpt:Y"]);
  assert.deepEqual(ids("chatgpt:X", recent, { ...old, key: "Z", userKey: "u" }), ["chatgpt:Y", "chatgpt:Z"], "another workspace is not the pinned one");
  const [x, z] = [{ ...old, userKey: "u" }, codex({ key: "Z", userKey: "u", windows: [week(1, -9, 2000)] })];
  assert.deepEqual(ids("chatgpt:user:u", x, z, recent), ["chatgpt:Y", "chatgpt:Z", "chatgpt:X"], "two workspaces leave the choice open");
  // An account of this host's own, whose limit reset, put before one from elsewhere.
  const expired = host(codex({ windows: [week(30, -4 * DAY, -60)] }));
  const [section] = viewQuota(expired, [host(recent)], NOW, { chatgpt: { id: "chatgpt:X", userKey: null } });
  assert.deepEqual([section?.accounts.map(({ key }) => key), section?.borrowed], [["X", "Y"], false]);
});

test("each limit says which harness and host it came from", () => {
  const mini = { ...week(30, -50), id: "mini", scope: "Codex Mini" };
  const own = { ...host(codex({ windows: [week(40, -300), mini] })), hostId: "here" };
  const other = { ...host(pi({ windows: [week(55, -1)] })), hostId: "there" };
  const [account] = accounts(own, [own, other]);
  const names = (offline = false) =>
    account!.sources.map((source) => sourceParts(source, account!, (id, mine) => ({ label: `${id}`, online: mine || !offline }), t).join(" · "));
  assert.deepEqual(names(true), ["wk · Pi · there · offline · matched by reset time", "Codex Mini · Codex · here"]);
  assert.deepEqual(account!.sources.map(({ observedAt }) => observedAt), [at(-1), at(-50)]);
  const mixed = { ...host(codex({ windows: [{ ...five(1, 0), id: "codex:300" }, week(40, -3 * DAY)] })), hostId: "here" };
  const pair = accounts(mixed, [mixed, { ...host(pi({ windows: [{ ...mini, observedAt: at(-1) }, week(39, -4 * DAY)] })), hostId: "there" }]);
  assert.equal(pair[0]!.sources.find(({ own }) => own)?.observedAt, at(-3 * DAY), "its newest limit must not vouch for an old one");
  const [alone] = accounts(host(claude({ windows: [five(1, -1)] })));
  assert.deepEqual(sourceParts(alone!.sources[0]!, alone!, () => null, t), [], "nothing to say with one source on one host");
});

test("a used-up limit on one model is not the whole plan's", () => {
  const fable = (used_: number, observed: number, resets: number) => ({ ...seven(used_, observed, resets), id: "fable", scope: "Fable" });
  const spent = (...windows: SavedWindow[]) => spentScopes(accounts(host(claude({ windows })))[0]!).map(({ scope, spent }) => [scope, spent]);
  assert.deepEqual(spent(seven(50, -1), fable(100, -1, 600)), [["Fable", "yes"]]);
  assert.deepEqual(spent(seven(50, -1), fable(99, -1, 600)), []);
  assert.deepEqual(spent(seven(100, -1), fable(100, -1, 600)), [], "the plan's own limit says more");
  assert.deepEqual(spent(seven(50, -1), fable(100, -60, -10)), [["Fable", "unconfirmed"]], "a reset time that passed proves nothing");
  assert.deepEqual(spent(seven(50, -1), fable(100, -2 * DAY, -DAY)), []);
  const [account] = accounts(host(claude({ windows: [seven(50, -1), fable(100, -60, -10)] })));
  assert.equal(account?.windows[1]?.usedPct, null);
});

test("an even pace follows the clock, however old the number is", () => {
  const share = (window: SavedWindow, now = NOW) => {
    const passed = timeShare(accounts(host(claude({ windows: [window] })))[0]!.windows[0]!, now);
    return passed === null ? null : Math.round(passed);
  };
  assert.equal(share(five(40, 0, 150)), 50);
  assert.equal(share(five(40, -30, 150)), 50, "now, not when the number was collected");
  assert.equal(share(five(40, 0, 150), NOW + 30 * 60_000), 60, "it moves without a new number");
  assert.equal(share(five(40, -149, 150)), 50, "also for a number from just after the period began");
  assert.equal(share(five(40, -149, 150), NOW + 149 * 60_000), 100, "until the reset");
  assert.equal(share(five(40, 30, 150)), 60, "a number from a host whose clock is ahead");
  assert.deepEqual([share(five(0, 0, 150)), share(five(100, 0, 150)), share(five(40, -60, -1))], [null, null, null]);
  assert.equal(share({ ...five(40, 0, 150), durationSeconds: null }), null);
  assert.equal(share(five(40, 0, 400)), 0, "a reset further away than the period is long");
});

test("a forecast follows the marker, and says nothing before it can know", () => {
  const look = (window: SavedWindow, now = NOW, measure: "used" | "left" = "used", locale = "en") => {
    const open = accounts(host(claude({ windows: [window] })))[0]!.windows[0]!;
    const ahead = forecast(open, now);
    const english = Object.assign(t, {});
    return ahead && [ahead.verdict, Math.round(ahead.usedPct), forecastNote(ahead, open, measure, now, { locale, t: english as never })];
  };
  assert.deepEqual(look(five(20, 0, 150)), ["enough", 40, "About 40% used by the reset"]);
  assert.deepEqual(look(five(20, 0, 150), NOW, "left"), ["enough", 40, "About 60% left at the reset"]);
  assert.deepEqual(look(five(50, 0, 150)), ["close", 100, "Just about lasts until the reset"]);
  const short = look(five(75, 0, 150));
  assert.deepEqual(short?.slice(0, 2), ["short", 150]);
  assert.match(String(short?.[2]), /^Runs out around \d{1,2}:\d0\s[AP]M$/);
  assert.equal(look(five(30, 0, 280)), null, "less than a tenth of the period has passed");
  assert.equal(look(five(0, 0, 150)), null);
  assert.equal(look(five(100, 0, 150)), null);
  assert.deepEqual(look(five(75, -120, 60))?.slice(0, 2), ["enough", 94], "an old number says less as time goes on");
  // Used 60% in half the week: the rest lasts a third of a week.
  const week = seven(60, 0, 3.5 * DAY);
  assert.equal(forecast({ ...week, resetEarlyAt: null, spent: null }, NOW)?.runsOutAt, NOW + (3.5 * DAY * 60_000 * 2) / 3);
});

test("the forecast agrees with the line, and never names a time that is over", () => {
  for (const collected of [30, -1, -90, -149]) {
    for (let used = 1; used < 100; used++) {
      for (let later = 0; later < 150; later += 7) {
        const now = NOW + later * 60_000;
        const window = combine("x", [claude({ windows: [five(used, collected, 150)] })], now).windows[0]!;
        const [line, ahead] = [timeShare(window, now)!, forecast(window, now)];
        assert.equal(ahead === null, line < 10);
        if (!ahead) continue;
        assert.ok(ahead.runsOutAt > now);
        if (used < line) assert.notEqual(ahead.verdict, "short", `${used}% used at ${line}%`);
      }
    }
  }
});
