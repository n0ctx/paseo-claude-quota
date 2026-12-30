import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { HARNESSES, readingSchema } from "./quota.ts";

/** Paseo's own Claude source, which reads the Claude Code login and queries Anthropic. */
const builtInSchema = z.object({
  /** "usage-off" means only Paseo's Usage switch holds it back. */
  status: z.enum(["active", "usage-off", "off"]),
  /** Providers whose Claude command lets it in. Empty while on if the Claude provider is disabled. */
  providers: z.array(z.string()),
  /** Providers it could read again if this plugin's flag left their command. */
  restorable: z.array(z.string()),
});

/**
 * "reopen": a session that was opened without a collector finished a reply. "silent": one with a
 * collector did, and no numbers came. "failed": the collector or its files cannot be used.
 */
export const healthSchema = z.enum(["waiting", "working", "reopen", "silent", "failed", "unsupported"]);
export type Health = z.infer<typeof healthSchema>;

export const snapshotSchema = z.object({
  readings: z.array(readingSchema),
  /** The host's choice of harnesses. */
  harnesses: z.record(z.enum(HARNESSES), z.boolean()),
  builtIn: builtInSchema,
  /** False on Windows hosts, where Claude and Pi sessions start without a collector. */
  wraps: z.boolean(),
  /** The host's ID in Paseo. Missing from older versions, like everything below. */
  hostId: z.string().optional(),
  /** How collecting goes, for each harness that is turned on. */
  health: z.partialRecord(z.enum(HARNESSES), healthSchema).optional(),
  /** Harnesses whose sessions outside Paseo are collected, and what went wrong with that. */
  terminals: z.partialRecord(z.enum(HARNESSES), z.enum(["on", "failed", "foreign"])).optional(),
  /** The host's email setting, for when another host shows its account. */
  showEmail: z.boolean(),
});

export type BuiltIn = z.infer<typeof builtInSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;

export const quotaWatch = defineSubscription({
  name: "quota.watch",
  input: z.object({}),
  event: snapshotSchema,
});

/** Reads Paseo's config file again and sends watchers a fresh snapshot. */
export const recheck = defineRpc({
  name: "snapshot.recheck",
  input: z.object({}),
  /** The command of each provider in the file. Missing from an older host, or if there is no readable file. */
  output: z.object({ commands: z.record(z.string(), z.array(z.string())).optional() }),
});

/** The app's language, for the notifications this host writes. */
export const setLanguage = defineRpc({
  name: "language.set",
  input: z.object({ locale: z.string().max(35) }),
  output: z.object({}),
});

export const deleteReadings = defineRpc({
  name: "readings.delete",
  input: z.object({}),
  output: z.object({}),
});
