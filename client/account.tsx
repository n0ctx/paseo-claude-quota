import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import chatgptIcon from "../shared/chatgpt.svg";
import claudeIcon from "../shared/claude.svg";
import type { Account, QuotaWindow, Subscription } from "../shared/quota.ts";
import { STALE_AFTER_MS, type Display } from "../shared/settings.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import type { Section } from "../shared/view.ts";
import { formatCollected, formatMoment, formatPct, formatReset, isStale, shownPct, toneFor } from "./format.ts";
import { longName, sourceNote, SUBSCRIPTION_NAMES } from "./labels.ts";
import { useMessages } from "./messages.ts";

export type Theme = PluginHostProps["theme"];
export const ICONS: Record<Subscription, { svg: string }> = {
  claude: { svg: claudeIcon },
  chatgpt: { svg: chatgptIcon },
};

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
  collectedAt,
  now,
  display,
  theme,
}: {
  window: QuotaWindow;
  /** The time shown for the account. A limit that is older says so itself. */
  collectedAt: string | null;
  now: number;
  display: Display;
  theme: Theme;
}) {
  const language = useMessages();
  const { t } = language;
  const { usedPct } = window;
  const { sm = 13, lg = 17 } = theme.fontSize ?? {};
  const { foreground, foregroundMuted, statusWarning } = theme.colors;
  const old = window.observedAt < (collectedAt ?? "") && isStale(window.observedAt, now, STALE_AFTER_MS[display.staleAfter]);
  return (
    <View style={{ gap: 7 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ flexShrink: 1, color: foreground, fontSize: sm }}>{longName(window, t)}</Text>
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
      {window.resetEarlyAt ? (
        <Text style={{ color: foregroundMuted, fontSize: sm }}>
          {t("resetEarly", { time: formatMoment(window.resetEarlyAt, now, language) })}
        </Text>
      ) : null}
      {old ? (
        <Text style={{ color: statusWarning, fontSize: sm }}>{formatCollected(window.observedAt, now, language)}</Text>
      ) : null}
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
export function SectionNote({ section, snapshot, theme }: { section: Section; snapshot: Snapshot; theme: Theme }) {
  const { t } = useMessages();
  if (section.borrowed) {
    return <Notice theme={theme} text={t("otherHosts", { name: SUBSCRIPTION_NAMES[section.subscription] })} icon="Info" />;
  }
  if (section.subscription === "claude" && !snapshot.wraps) return <Notice theme={theme} text={t("windowsHost")} />;
  return null;
}

/** One account's limits, in the sidebar popover and on the settings screen. */
export function AccountSection({
  account,
  now,
  display,
  theme,
  action,
}: {
  account: Account;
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
  const { collectedAt, limitReached, subscription } = account;
  const stale = isStale(collectedAt, now, STALE_AFTER_MS[display.staleAfter]);
  const source = sourceNote(account, t);
  // A full meter already says so.
  const refused = limitReached !== null && !account.windows.some(({ usedPct }) => usedPct !== null && usedPct >= 100);
  return (
    <View style={{ gap: 18 }}>
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon icon={ICONS[subscription]} size={16} color={foreground} />
          <Text style={{ flex: 1, color: foreground, fontSize: base, fontWeight: "600" }} numberOfLines={1}>
            {account.plan ?? SUBSCRIPTION_NAMES[subscription]}
          </Text>
          {action}
        </View>
        {display.showEmail && account.label ? (
          <Text numberOfLines={1} style={{ color: foregroundMuted, fontSize: sm }}>
            {account.label}
          </Text>
        ) : null}
        {source ? <Text style={{ color: foregroundMuted, fontSize: sm }}>{source}</Text> : null}
      </View>
      {account.windows.map((window) => (
        <WindowSection key={window.id} window={window} collectedAt={collectedAt} now={now} display={display} theme={theme} />
      ))}
      {refused ? (
        <Notice theme={theme} text={t("limitReached", { time: formatMoment(limitReached.at, now, language) })} />
      ) : null}
      {account.formatChanged ? <Notice theme={theme} text={t(`formatChanged.${subscription}`)} /> : null}
      {collectedAt || !refused ? (
        <Text style={{ color: stale ? statusWarning : foregroundMuted, fontSize: sm }}>
          {collectedAt ? formatCollected(collectedAt, now, language) : t(`noData.${subscription}`)}
        </Text>
      ) : null}
    </View>
  );
}
