import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { HARNESSES, readingSchema } from "./quota.ts";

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
  /** Nothing reads it since 0.0.6. */
  builtIn: z.unknown().optional(),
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

export type Snapshot = z.infer<typeof snapshotSchema>;

export const quotaWatch = defineSubscription({
  name: "quota.watch",
  input: z.object({}),
  event: snapshotSchema,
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
