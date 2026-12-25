import { collectedAt, type AccountQuota, type QuotaWindow, type Snapshot } from "../shared/snapshot.ts";

const observed = (window: QuotaWindow) => Date.parse(window.observedAt);

/** An account's limits are the same on every host, so each one shows its most recent reading. */
function mergeAccount(own: AccountQuota, readings: AccountQuota[]): AccountQuota {
  const newest = new Map<QuotaWindow["id"], QuotaWindow>();
  for (const window of readings.flatMap(({ windows }) => windows)) {
    const known = newest.get(window.id);
    if (!known || observed(window) > observed(known)) newest.set(window.id, window);
  }
  // A host whose readings are not shown cannot say anything about the numbers that are.
  const shown = readings.filter(({ windows }) => windows.some((w) => newest.get(w.id) === w));
  const windows = (["five_hour", "seven_day"] as const).flatMap((id) => newest.get(id) ?? []);
  return {
    ...own,
    plan: own.plan ?? readings.find(({ plan }) => plan)?.plan ?? null,
    windows,
    collectedAt: collectedAt(windows),
    formatChanged: (shown.length > 0 ? shown : [own]).some(({ formatChanged }) => formatChanged),
  };
}

/**
 * Accounts signed in on other hosts, most recent first, for a host with no Claude login. An email
 * hidden on any host that has the account stays hidden.
 */
function borrowAccounts(others: Snapshot[]): AccountQuota[] {
  const hidden = new Set(
    others.filter(({ showEmail }) => !showEmail).flatMap(({ accounts }) => accounts.map(({ key }) => key)),
  );
  const byKey = new Map<string, AccountQuota>();
  for (const { accounts } of others) {
    for (const account of accounts) {
      if (!account.signedIn || account.windows.length === 0) continue;
      const known = byKey.get(account.key);
      const label = hidden.has(account.key) ? "" : account.label;
      byKey.set(account.key, known ? mergeAccount(known, [known, account]) : { ...account, label });
    }
  }
  const age = ({ collectedAt: at }: AccountQuota) => Date.parse(at ?? "") || 0;
  return [...byKey.values()].sort((a, b) => age(b) - age(a));
}

export interface MergedSnapshot extends Snapshot {
  /** The first accounts come from other hosts, because this one has no Claude login. */
  borrowed: boolean;
}

/** `own` with the newest readings from any number of other hosts. */
export function withNewest(own: Snapshot, all: readonly Snapshot[]): MergedSnapshot {
  const others = all.filter((snapshot) => snapshot !== own);
  const accounts = own.accounts.map((account) => {
    const same = others.flatMap((other) => other.accounts.filter(({ key }) => key === account.key));
    return mergeAccount(account, [account, ...same]);
  });
  const signedIn = accounts.some((account) => account.signedIn);
  const borrowed = (signedIn ? [] : borrowAccounts(others)).map((account) => {
    // This host may have kept a newer reading from before it signed out.
    const kept = own.accounts.filter(({ key }) => key === account.key);
    return mergeAccount(account, [account, ...kept]);
  });
  const keys = new Set(borrowed.map(({ key }) => key));
  return {
    ...own,
    accounts: [...borrowed, ...accounts.filter(({ key }) => !keys.has(key))],
    borrowed: borrowed.length > 0,
  };
}
