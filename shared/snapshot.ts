import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const quotaWindowSchema = z.object({
  id: z.enum(["five_hour", "seven_day"]),
  /** Null once the window has reset: another device may already have used the new one. */
  usedPct: z.number().nullable(),
  resetsAt: z.string().nullable(),
  observedAt: z.string(),
});

const accountQuotaSchema = z.object({
  key: z.string(),
  label: z.string(),
  plan: z.string().nullable(),
  /** Empty until the first reply is collected. */
  windows: z.array(quotaWindowSchema),
  collectedAt: z.string().nullable(),
  /** Claude Code sent a quota event this plugin could not read. */
  formatChanged: z.boolean(),
  /** The account new sessions run on. */
  signedIn: z.boolean(),
});

/** Paseo's own Claude source, which reads the Claude Code login and queries Anthropic. */
const builtInSchema = z.object({
  /** "usage-off" means only Paseo's Usage switch holds it back. */
  status: z.enum(["active", "usage-off", "off"]),
  /** Providers whose Claude command lets it in. Empty while on if the Claude provider is disabled. */
  providers: z.array(z.string()),
  /** Providers it could read again if this plugin's flag left their command. */
  restorable: z.array(z.string()),
});

export const snapshotSchema = z.object({
  /** The signed-in account first, then others whose windows are still open. */
  accounts: z.array(accountQuotaSchema),
  builtIn: builtInSchema,
  /** False on Windows hosts, where sessions run without the relay. */
  collects: z.boolean(),
  /** The host's email setting, for when another host shows its account. */
  showEmail: z.boolean(),
});

export type QuotaWindow = z.infer<typeof quotaWindowSchema>;
export type AccountQuota = z.infer<typeof accountQuotaSchema>;
export type BuiltIn = z.infer<typeof builtInSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;

/** The oldest reading still on screen, so the time shown never overstates freshness. */
export function collectedAt(windows: QuotaWindow[]): string | null {
  const open = windows.filter(({ resetsAt }) => resetsAt !== null).map((w) => w.observedAt);
  if (open.length > 0) return open.sort()[0] ?? null;
  return windows.map(({ observedAt }) => observedAt).sort().at(-1) ?? null;
}

export const quotaWatch = defineSubscription({
  name: "quota.watch",
  input: z.object({}),
  event: snapshotSchema,
});

/** Sends watchers a fresh snapshot after the settings screen edits Paseo's config. */
export const recheck = defineRpc({
  name: "snapshot.recheck",
  input: z.object({}),
  output: z.object({}),
});

export const deleteReadings = defineRpc({
  name: "readings.delete",
  input: z.object({}),
  output: z.object({}),
});
