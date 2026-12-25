import {
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { AccountQuota } from "../shared/snapshot.ts";
import {
  listAccounts,
  readAccount,
  readBuiltIn,
  readSignedInAccount,
  usesOtherCredentials,
} from "./accounts.ts";

export const NO_DATA_YET = "No data yet. It appears after Claude's next reply in Paseo.";

/** Names match Paseo's built-in Claude card. */
const WINDOW_NAMES = {
  five_hour: { id: "five_hour", label: "Session", shortLabel: "5h", durationSeconds: 5 * 3600 },
  seven_day: { id: "weekly", label: "Weekly", shortLabel: "wk", durationSeconds: 7 * 86_400 },
};

export const inputSchema = z.object({ accountKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

export async function discover(
  scope: UsageScope,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  showEmail = true,
): Promise<UsageAccount[]> {
  const toUsageAccount = (key: string, email: string): UsageAccount => ({
    key,
    label: showEmail ? email : "Claude",
    harness: "Claude",
    provider: "claude",
    input: { accountKey: key },
  });
  if (scope.kind === "global") {
    const accounts = await listAccounts(dataDir, await readSignedInAccount(env));
    return accounts.map(({ key, label }) => toUsageAccount(key, label));
  }
  if (scope.provider !== "claude" || usesOtherCredentials(scope.env)) return [];
  const signedIn = await readSignedInAccount(scope.env);
  return signedIn ? [toUsageAccount(signedIn.key, signedIn.label)] : [];
}

export async function fetchReport(
  input: unknown,
  dataDir: string,
  paseoHome: string,
  staleAfterMs: number,
): Promise<UsageReport> {
  const account = await readAccount(dataDir, inputSchema.parse(input).accountKey);
  return toReport(account, (await readBuiltIn(paseoHome)).status === "active", staleAfterMs);
}

export function toReport(
  account: AccountQuota | null,
  builtInActive: boolean,
  staleAfterMs: number,
  now = Date.now(),
): UsageReport {
  if (!account || account.windows.length === 0 || !account.collectedAt) {
    return unavailable({ kind: "no_quota", detail: NO_DATA_YET });
  }
  const details: UsageDetail[] = [
    {
      id: "collected",
      label: "Last collected",
      value: formatTime(account.collectedAt),
      tone: now - Date.parse(account.collectedAt) > staleAfterMs ? "warning" : "default",
    },
  ];
  if (account.formatChanged) {
    details.push({ id: "format", label: "Quota format", value: "Changed in Claude Code", tone: "warning" });
  }
  if (builtInActive) {
    details.push({ id: "built-in", label: "Built-in Claude source", value: "Still active", tone: "danger" });
  }
  return {
    status: "available",
    ...(account.plan ? { planLabel: account.plan } : {}),
    observedAt: account.collectedAt,
    windows: account.windows.map((window) =>
      windowFromUsedPct({
        ...WINDOW_NAMES[window.id],
        summary: true,
        utilizationPct: window.usedPct,
        resetsAt: window.resetsAt,
        tone: toneFromUsedPct(window.usedPct),
      }),
    ),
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
