import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const displaySettings = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({
    sidebarLimits: z.enum(["both", "five_hour", "seven_day"]).default("both"),
    measure: z.enum(["used", "left"]).default("used"),
    staleAfter: z.enum(["30m", "1h", "3h", "12h"]).default("1h"),
    showEmail: z.boolean().default(true),
  }),
});

export type Display = z.infer<typeof displaySettings.schema>;
export const defaultDisplay: Display = displaySettings.schema.parse({});
/** For when the saved choices cannot be read. The user may have hidden the email. */
export const fallbackDisplay: Display = { ...defaultDisplay, showEmail: false };

const MINUTE = 60_000;
export const STALE_AFTER_MS: Record<Display["staleAfter"], number> = {
  "30m": 30 * MINUTE,
  "1h": 60 * MINUTE,
  "3h": 180 * MINUTE,
  "12h": 720 * MINUTE,
};
