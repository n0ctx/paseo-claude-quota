import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromReportedDuration,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { combine, type Account, type Harness, type Subscription } from "../shared/quota.ts";
import { isLeftover, viewQuota, type HostReadings } from "../shared/view.ts";

export const PRODUCTS: Record<Subscription, { name: string; noData: string; formatChanged: string }> = {
  claude: {
    name: "Claude",
    noData: "No data yet. It appears after Claude's next reply in Paseo.",
    formatChanged: "Changed in Claude Code",
  },
  chatgpt: {
    name: "ChatGPT",
    noData: "No data yet. It appears after the next reply in Codex, or in Pi with a ChatGPT login.",
    formatChanged: "Changed by OpenAI",
  },
};
const HARNESS_NAMES: Record<Harness, string> = { "claude-code": "Claude", codex: "Codex", pi: "Pi" };

export const inputSchema = z.object({ accountKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/** Paseo needs a key for every account, also for one whose identity the harness does not give. */
const usageKey = ({ key, id }: Account) => key ?? hashAccountKey(id);

/** This host's accounts on one subscription. */
export function listAccounts(subscription: Subscription, host: HostReadings, now = Date.now()): Account[] {
  return viewQuota(host, [host], now).find((section) => section.subscription === subscription)?.accounts ?? [];
}

export function toUsageAccount(account: Account): UsageAccount {
  const { name } = PRODUCTS[account.subscription];
  return {
    key: usageKey(account),
    label: account.label || (account.key ? (account.plan ?? name) : `${account.plan ?? name} in ${HARNESS_NAMES[account.harnesses[0]!]}`),
    harness: account.harnesses[0] ? HARNESS_NAMES[account.harnesses[0]] : name,
    provider: account.subscription === "claude" ? "claude" : "openai",
    input: { accountKey: usageKey(account) },
  };
}

/** The ChatGPT account a session most likely spends. Paseo asks this for sessions of every kind. */
export function chatgptSessionAccount(
  scope: Extract<UsageScope, { kind: "session" }>,
  accounts: Account[],
  codexAccount: string | null,
): Account | undefined {
  if (scope.provider === "codex") return codexAccount ? accounts.find(({ key }) => key === codexAccount) : undefined;
  if (scope.provider === "pi" && scope.model?.startsWith("openai-codex/")) {
    const byPi = accounts.filter(({ reportedAt }) => reportedAt.pi !== undefined);
    return byPi.sort((a, b) => Number(isLeftover(a)) - Number(isLeftover(b)) || b.reportedAt.pi! - a.reportedAt.pi!)[0];
  }
  return undefined;
}

export function report(subscription: Subscription, host: HostReadings, input: unknown, staleAfterMs: number, now = Date.now()): UsageReport {
  const { accountKey } = inputSchema.parse(input);
  const listed = listAccounts(subscription, host, now).find((candidate) => usageKey(candidate) === accountKey);
  // A session can use an account that is not signed in by default, so it may not be listed.
  const [first, ...rest] = host.readings.filter((r) => r.subscription === subscription && r.key === accountKey && host.harnesses[r.harness]);
  const account = listed ?? (first ? combine(accountKey, [first, ...rest], now) : null);
  return toReport(subscription, account, staleAfterMs, now);
}

export function toReport(
  subscription: Subscription,
  account: Account | null,
  staleAfterMs: number,
  now = Date.now(),
): UsageReport {
  const product = PRODUCTS[subscription];
  // A refusal can come before any numbers.
  const collectedAt = account?.collectedAt ?? account?.limitReached?.at;
  if (!account || !collectedAt) return unavailable({ kind: "no_quota", detail: product.noData });
  const isOld = (at: string) => now - Date.parse(at) > staleAfterMs;
  const details: UsageDetail[] = [
    { id: "collected", label: "Last collected", value: formatTime(collectedAt), tone: isOld(collectedAt) ? "warning" : "default" },
    ...account.windows
      .filter(({ observedAt, scope }) => scope !== null && isOld(observedAt) && observedAt < collectedAt)
      .map(({ id, scope, observedAt }): UsageDetail => ({ id: `collected-${id}`, label: `${scope} collected`, value: formatTime(observedAt), tone: "warning" })),
  ];
  if (account.limitReached) {
    details.push({ id: "limit", label: "Limit reached", value: formatTime(account.limitReached.at), tone: "danger" });
  }
  if (account.formatChanged) {
    details.push({ id: "format", label: "Quota format", value: product.formatChanged, tone: "warning" });
  }
  return {
    status: "available",
    ...(account.plan ? { planLabel: account.plan } : {}),
    observedAt: collectedAt,
    windows: account.windows.map((window) => {
      const named = windowFromReportedDuration({
        durationSeconds: window.durationSeconds,
        ...(window.scope ? { scope: { id: window.id, label: window.scope } } : {}),
        unknown: { id: window.id, label: "Limit", shortLabel: "" },
        utilizationPct: window.usedPct,
        resetsAt: window.resetsAt,
        summary: window.scope === null,
        tone: toneFromUsedPct(window.usedPct),
      });
      // The name on Paseo's own Claude card.
      return subscription === "claude" && window.id === "five_hour" ? { ...named, label: "Session" } : named;
    }),
    details,
  };
}

/** Absolute, because Paseo caches the text. Uses the host's time zone. */
function formatTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}
