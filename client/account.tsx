import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import claudeIcon from "../shared/icon.svg";
import { STALE_AFTER_MS, type Display } from "../shared/settings.ts";
import type { AccountQuota, QuotaWindow } from "../shared/snapshot.ts";
import { formatCollected, formatPct, formatReset, isStale, shownPct, toneFor } from "./format.ts";
import { useMessages } from "./messages.ts";
import type { MergedSnapshot } from "./newest.ts";
import { usedNow } from "./state.ts";

export type Theme = PluginHostProps["theme"];
export const ICON = { svg: claudeIcon };

export function Meter({
  usedPct,
  measure,
  height,
  theme,
}: {
  usedPct: number | null;
  measure: Display["measure"];
  height: number;
  theme: Theme;
}) {
  const { border, statusSuccess, statusWarning, statusDanger } = theme.colors;
  const fill = { ok: statusSuccess, warning: statusWarning, danger: statusDanger };
  const shown = usedPct === null ? 0 : shownPct(usedPct, measure);
  return (
    <View style={{ height, borderRadius: height / 2, backgroundColor: border, overflow: "hidden" }}>
      {usedPct === null ? null : (
        <View
          style={{
            height,
            // Keep a sliver visible so a small share does not look like an empty meter.
            minWidth: shown > 0 ? height : 0,
            width: `${Math.min(100, shown)}%`,
            borderRadius: height / 2,
            backgroundColor: fill[toneFor(usedPct)],
          }}
        />
      )}
    </View>
  );
}

function WindowSection({
  window,
  now,
  display,
  theme,
}: {
  window: QuotaWindow;
  now: number;
  display: Display;
  theme: Theme;
}) {
  const language = useMessages();
  const { t } = language;
  const usedPct = usedNow(window, now);
  const { sm = 13, lg = 17 } = theme.fontSize ?? {};
  const { foreground, foregroundMuted } = theme.colors;
  return (
    <View style={{ gap: 7 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between" }}>
        <Text style={{ color: foreground, fontSize: sm }}>{t(`limits.${window.id}`)}</Text>
        <Text style={{ color: foreground, fontSize: lg, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatPct(usedPct, display.measure)}
          {usedPct === null ? null : (
            <Text style={{ color: foregroundMuted, fontSize: sm, fontWeight: "400" }}>
              {` ${t(display.measure)}`}
            </Text>
          )}
        </Text>
      </View>
      <Meter usedPct={usedPct} measure={display.measure} height={6} theme={theme} />
      <Text style={{ color: foregroundMuted, fontSize: sm }}>
        {formatReset(window.resetsAt, now, language)}
      </Text>
    </View>
  );
}

export function Notice({
  text,
  theme,
  icon = "TriangleAlert",
  children,
}: {
  text: string;
  theme: Theme;
  /** "Info" is for a note that needs no action. */
  icon?: "TriangleAlert" | "Info";
  children?: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ paddingTop: 2 }}>
        <Icon
          name={icon}
          size={14}
          color={icon === "Info" ? theme.colors.foregroundMuted : theme.colors.statusWarning}
        />
      </View>
      <View style={{ flex: 1, gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 13 }}>{text}</Text>
        {children}
      </View>
    </View>
  );
}

/** Why the numbers may not be this host's own, if anything needs saying. */
export function hostNote({ borrowed, collects }: MergedSnapshot): "otherHosts" | "windowsHost" | null {
  if (borrowed) return "otherHosts";
  return collects ? null : "windowsHost";
}

/** One account's limits, in the sidebar popover and on the settings screen. */
export function AccountSection({
  account,
  now,
  display,
  theme,
  action,
}: {
  account: AccountQuota;
  now: number;
  display: Display;
  theme: Theme;
  /** Sits at the end of the heading. */
  action?: ReactNode;
}) {
  const language = useMessages();
  const { t } = language;
  const { sm = 13, base = 15 } = theme.fontSize ?? {};
  const { foreground, foregroundMuted, statusWarning } = theme.colors;
  const { collectedAt } = account;
  const stale = isStale(collectedAt, now, STALE_AFTER_MS[display.staleAfter]);
  return (
    <View style={{ gap: 18 }}>
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon icon={ICON} size={16} color={foreground} />
          <Text style={{ flex: 1, color: foreground, fontSize: base, fontWeight: "600" }} numberOfLines={1}>
            {account.plan ?? "Claude"}
          </Text>
          {action}
        </View>
        {display.showEmail && account.label ? (
          <Text numberOfLines={1} style={{ color: foregroundMuted, fontSize: sm }}>
            {account.label}
          </Text>
        ) : null}
      </View>
      {account.windows.map((window) => (
        <WindowSection key={window.id} window={window} now={now} display={display} theme={theme} />
      ))}
      {account.formatChanged ? <Notice theme={theme} text={t("formatChanged")} /> : null}
      <Text style={{ color: stale ? statusWarning : foregroundMuted, fontSize: sm }}>
        {collectedAt ? formatCollected(collectedAt, now, language) : t("noData")}
      </Text>
    </View>
  );
}
