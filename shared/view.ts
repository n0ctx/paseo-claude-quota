import {
  combine,
  hasOpenWindow,
  lastSeen,
  looksSame,
  SUBSCRIPTIONS,
  type Account,
  type Harness,
  type Reading,
  type Subscription,
} from "./quota.ts";

export interface HostReadings {
  readings: Reading[];
  /** Harnesses the user wants collected and shown on this host. */
  harnesses: Record<Harness, boolean>;
  showEmail: boolean;
}

export interface Section {
  subscription: Subscription;
  /** The one the sidebar shows comes first. */
  accounts: Account[];
  /** The accounts come from other hosts, because this one has none. */
  borrowed: boolean;
  /** The first account is the one the sidebar row speaks for. */
  current: Account | null;
}

interface Group {
  account: Account;
  own: boolean;
  signedInHere: boolean;
  signedInElsewhere: boolean;
}

/** What `own` shows, with the newest readings from any number of other hosts. */
export function viewQuota(own: HostReadings, all: readonly HostReadings[], now: number): Section[] {
  const hosts = [own, ...all.filter((host) => host !== own)];
  return SUBSCRIPTIONS.flatMap((subscription) => {
    const groups = groupAccounts(subscription, own, hosts, now);
    const section = subscription === "claude" ? signedInSection(groups) : newestSection(groups);
    if (section.accounts.length === 0) return [];
    return [{ subscription, ...section }];
  });
}

function groupAccounts(subscription: Subscription, own: HostReadings, hosts: HostReadings[], now: number): Group[] {
  const entries = hosts.flatMap((host, index) =>
    host.readings
      .filter((reading) => reading.subscription === subscription && own.harnesses[reading.harness])
      .map((reading) => ({ host, index, reading })),
  );
  const named = entries.filter(({ reading }) => reading.key);
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const { reading, index } = entry;
    const key = reading.key ?? named.find((other) => looksSame(reading, other.reading, now))?.reading.key;
    const id = `${subscription}:${key ?? `${reading.harness}:${index}`}`;
    groups.set(id, [...(groups.get(id) ?? []), entry]);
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
type Found = Omit<Section, "subscription">;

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
  const known = groups.filter(({ account }) => account.windows.length > 0 || account.limitReached).sort(newestFirst);
  const own = known.filter((group) => group.own);
  const isOpen = ({ account }: Group) => hasOpenWindow(account) || account.limitReached !== null;
  // What this host knew before a reset says less than what another host knows now.
  const shown = [own.filter(isOpen), known.filter(isOpen), own.slice(0, 1), known.slice(0, 1)].find((groups) => groups.length > 0) ?? [];
  const accounts = shown.map(({ account }) => account);
  return { accounts, borrowed: shown.length > 0 && !shown.some((group) => group.own), current: accounts[0] ?? null };
}
