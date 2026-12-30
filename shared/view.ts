import {
  areApart,
  combine,
  hasOpenWindow,
  isShort,
  lastSeen,
  looksSame,
  splitReplies,
  SUBSCRIPTIONS,
  type Account,
  type Harness,
  type HostedReading,
  type Reading,
  type Subscription,
  withoutCutShort,
} from "./quota.ts";
import type { Pin } from "./settings.ts";

export interface HostReadings {
  readings: Reading[];
  /** Harnesses the user wants collected and shown on this host. */
  harnesses: Record<Harness, boolean>;
  showEmail: boolean;
  hostId?: string | undefined;
}

/** The accounts the user put first. */
export type Pinned = Partial<Record<Subscription, Pin | null>>;

export interface Section {
  subscription: Subscription;
  /** The one the sidebar shows comes first. */
  accounts: Account[];
  /** The accounts come from other hosts, because this one has none. */
  borrowed: boolean;
  /** The first account is the one the sidebar row speaks for. */
  current: Account | null;
  /** The `Account.id` the user put first, if it is here. */
  pinned: string | null;
}

interface Group {
  account: Account;
  own: boolean;
  signedInHere: boolean;
  signedInElsewhere: boolean;
}

/** What `own` shows, with the newest readings from any number of other hosts. */
export function viewQuota(own: HostReadings, all: readonly HostReadings[], now: number, pinned: Pinned = {}): Section[] {
  const hosts = [own, ...all.filter((host) => host !== own)];
  return SUBSCRIPTIONS.flatMap((subscription) => {
    const groups = groupAccounts(subscription, own, hosts, now);
    const section = subscription === "claude" ? signedInSection(groups) : newestSection(groups);
    const first = pinnedGroup(groups, pinned[subscription]);
    const accounts = first ? [first.account, ...section.accounts.filter((account) => account !== first.account)] : section.accounts;
    if (accounts.length === 0) return [];
    return [
      {
        subscription,
        accounts,
        borrowed: section.borrowed && !first?.own,
        current: first?.account ?? section.current,
        pinned: first?.account.id ?? null,
      },
    ];
  });
}

/** Whether this host's plans are known and none has a limit shorter than a day, as on the largest ones. */
export function hasOnlyLongLimits(own: HostReadings, now: number): boolean {
  const windows = viewQuota(own, [own], now).flatMap(({ accounts }) => accounts.flatMap((account) => account.windows));
  const general = windows.filter(({ scope, durationSeconds }) => scope === null && durationSeconds !== null);
  return general.length > 0 && !general.some(isShort);
}

const userId = (subscription: Subscription, userKey: string) => `${subscription}:user:${userKey}`;

/**
 * An account can be known by its user alone at first, or again once Codex's files are too old to
 * count. The pin then follows the user, unless that leaves a choice between accounts.
 */
function pinnedGroup(groups: Group[], pin: Pin | null | undefined): Group | undefined {
  if (!pin) return;
  const known = groups.filter(({ account }) => hasData(account));
  const exact = known.find(({ account }) => account.id === pin.id);
  if (exact || !pin.userKey) return exact;
  const sameUser = known.filter(({ account }) => account.userKey === pin.userKey);
  const [only, ...others] = sameUser;
  const byUser = ({ id, subscription }: Pick<Account, "id" | "subscription">) => id === userId(subscription, pin.userKey!);
  if (!only || others.length > 0) return;
  return byUser(only.account) || byUser({ ...only.account, id: pin.id }) ? only : undefined;
}

/** Whether the account can be found again later. */
export const canPin = ({ key, userKey }: Account): boolean => Boolean(key ?? userKey);
const hasData = ({ windows, limitReached }: Account) => windows.length > 0 || limitReached !== null;

interface Owner {
  id: string;
  /** The account follows from the plan and reset time only. */
  inferred: boolean;
}

/**
 * The account a reading belongs to, or null for one of its own. A harness that names only the user
 * can still mean one of several accounts, and one that names nobody leaves the plan and reset time
 * to go by. Users that are known to differ are never joined, and a match with two accounts is none.
 */
function ownerOf(reading: Reading, known: readonly Reading[], now: number): Owner | null {
  const { subscription, key, userKey } = reading;
  if (key) return { id: `${subscription}:${key}`, inferred: false };
  const named = known.filter((other) => other.key);
  const sameUser = named.filter((other) => userKey && other.userKey === userKey && other.plan === reading.plan);
  // The user may have one more account, which no harness has named.
  const hasMore = known.some((other) => !other.key && other.userKey === userKey && other.plan === reading.plan && sameUser.some((each) => areApart(other, each)));
  if (!hasMore && new Set(sameUser.map((other) => other.key)).size === 1) return { id: `${subscription}:${sameUser[0]!.key}`, inferred: false };
  const possible = sameUser.length > 0 ? sameUser : userKey ? named.filter((other) => !other.userKey) : known;
  const [match, ...others] = new Set(possible.filter((other) => looksSame(reading, other, now)).map((other) => ownerOf(other, known, now)!.id));
  if (match && others.length === 0) return { id: match, inferred: true };
  return userKey ? { id: userId(subscription, userKey), inferred: false } : null;
}

function groupAccounts(subscription: Subscription, own: HostReadings, hosts: HostReadings[], now: number): Group[] {
  const entries = hosts.flatMap((host, index) =>
    host.readings
      .filter((reading) => reading.subscription === subscription && own.harnesses[reading.harness])
      .flatMap((reading) => (reading.key ? [reading] : splitReplies(reading)))
      .map((reading) => ({ host, index, reading })),
  );
  const identified = entries.map(({ reading }) => reading).filter(({ key, userKey }) => key ?? userKey);
  const groups = new Map<string, { host: HostReadings; reading: HostedReading }[]>();
  for (const { host, index, reading } of entries) {
    const { id, inferred } = ownerOf(reading, identified, now) ?? { id: `${subscription}:${reading.harness}:${index}`, inferred: false };
    // Pi does not name the account, and can bring numbers from a period that Codex already saw end.
    const current = reading.key ? reading : withoutCutShort(reading, identified.filter(({ key }) => key && id === `${subscription}:${key}`));
    const hosted = { ...current, seenAt: lastSeen(reading), hostId: host.hostId ?? null, own: host === own, inferred };
    groups.set(id, [...(groups.get(id) ?? []), { host, reading: hosted }]);
  }
  return [...groups].flatMap(([id, members]) => {
    const [first, ...rest] = members.map(({ reading }) => reading);
    if (!first) return [];
    const here = members.filter(({ host }) => host === own);
    const account = combine(id, [first, ...rest], now);
    // This host's own choice covers its own accounts. For others, any host that hides the email wins.
    const hidden = here.length > 0 ? !own.showEmail : members.some(({ host }) => !host.showEmail);
    return [
      {
        account: hidden ? { ...account, label: "" } : account,
        own: here.length > 0,
        signedInHere: here.some(({ reading }) => reading.signedIn),
        signedInElsewhere: members.some(({ host, reading }) => host !== own && reading.signedIn),
      },
    ];
  });
}

const newestFirst = (a: Group, b: Group) => lastSeen(b.account) - lastSeen(a.account);
/** Nothing but limits on one model, from a reply that did not say whose they are. */
export const isLeftover = (account: Account) => !canPin(account) && account.windows.length > 0 && account.windows.every(({ scope }) => scope !== null);
type Found = Omit<Section, "subscription" | "pinned">;

/** For a harness that says who is signed in: that account, then others with an open window. */
function signedInSection(groups: Group[]): Found {
  const current = groups.filter((group) => group.signedInHere);
  const borrowed =
    current.length > 0 ? [] : groups.filter((g) => g.signedInElsewhere && g.account.windows.length > 0).sort(newestFirst);
  const first = [...current, ...borrowed];
  const others = groups.filter((group) => group.own && !first.includes(group) && hasOpenWindow(group.account));
  return {
    accounts: [...first, ...others].map(({ account }) => account),
    borrowed: borrowed.length > 0,
    current: first[0]?.account ?? null,
  };
}

/** For harnesses that do not: the account used last, on this host if it has any. */
function newestSection(groups: Group[]): Found {
  const known = groups.filter(({ account }) => hasData(account)).sort((a, b) => Number(isLeftover(a.account)) - Number(isLeftover(b.account)) || newestFirst(a, b));
  const own = known.filter((group) => group.own);
  const isOpen = ({ account }: Group) => hasOpenWindow(account) || account.limitReached !== null;
  // What this host knew before a reset says less than what another host knows now.
  const shown = [own.filter(isOpen), known.filter(isOpen), own.slice(0, 1), known.slice(0, 1)].find((groups) => groups.length > 0) ?? [];
  const accounts = shown.map(({ account }) => account);
  return { accounts, borrowed: shown.length > 0 && !shown.some((group) => group.own), current: accounts[0] ?? null };
}
