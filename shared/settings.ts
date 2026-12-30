import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const LIMITS_BEFORE_2: Record<string, string> = { five_hour: "shortest", seven_day: "longest" };

/** An account by `Account.id`, with its user for when only that is known. */
const pinSchema = z.object({ id: z.string(), userKey: z.string().nullable() });
export type Pin = z.infer<typeof pinSchema>;

export const displaySettings = defineSettings({
  id: "display",
  scope: "host",
  version: 2,
  schema: z.object({
    /** An account with one limit shows it whatever this says. */
    sidebarLimits: z.enum(["both", "shortest", "longest"]).default("both"),
    measure: z.enum(["used", "left"]).default("used"),
    staleAfter: z.enum(["30m", "1h", "3h", "12h"]).default("1h"),
    showEmail: z.boolean().default(true),
    /** Notifications when a limit is nearly used up or likely to run out early. */
    alerts: z.boolean().default(true),
    /** Off stops collecting from the harness as well as showing it. */
    harnesses: z
      .object({
        "claude-code": z.boolean().default(true),
        codex: z.boolean().default(true),
        pi: z.boolean().default(true),
      })
      .prefault({}),
    /** The account that leads each row. Null follows the account in use. */
    pinned: z
      .object({ claude: pinSchema.nullable().default(null), chatgpt: pinSchema.nullable().default(null) })
      .prefault({}),
    /** Whether to collect from sessions outside Paseo. Each installs one file in the harness's own folder. */
    terminals: z
      .object({ "claude-code": z.boolean().default(false), pi: z.boolean().default(false) })
      .prefault({}),
  }),
  migrate: (values) => {
    const saved = z.record(z.string(), z.unknown()).parse(values);
    const limits = String(saved.sidebarLimits ?? "both");
    return { ...saved, sidebarLimits: LIMITS_BEFORE_2[limits] ?? limits };
  },
});

export type Display = z.infer<typeof displaySettings.schema>;
export const defaultDisplay: Display = displaySettings.schema.parse({});
/** For when the saved choices cannot be read. The user may have hidden the email or turned a harness off. */
export const fallbackDisplay: Display = {
  ...defaultDisplay,
  showEmail: false,
  harnesses: { "claude-code": false, codex: false, pi: false },
};

const MINUTE = 60_000;
export const STALE_AFTER_MS: Record<Display["staleAfter"], number> = {
  "30m": 30 * MINUTE,
  "1h": 60 * MINUTE,
  "3h": 180 * MINUTE,
  "12h": 720 * MINUTE,
};
