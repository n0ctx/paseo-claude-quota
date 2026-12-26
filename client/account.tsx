import { useHosts, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import chatgptIcon from "../shared/chatgpt.svg";
import claudeIcon from "../shared/claude.svg";
import { timeShare, type Account, type Harness, type QuotaWindow, type Subscription } from "../shared/quota.ts";
import { STALE_AFTER_MS, type Display } from "../shared/settings.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import type { Section } from "../shared/view.ts";
import { formatCollected, formatMoment, formatPct, formatReset, isStale, shownPct, toneFor } from "./format.ts";
import { HARNESS_NAMES, longName, paceNote, sourceParts, spentScopes, SUBSCRIPTION_NAMES, type HostName } from "./labels.ts";
import { useMessages } from "./messages.ts";

export type Theme = PluginHostProps["theme"];
export const ICONS: Record<Subscription, { svg: string }> = {
  claude: { svg: claudeIcon },
  chatgpt: { svg: chatgptIcon },
};

/** Which harnesses spend a subscription. */
const SPENT_BY: Record<Subscription, Harness[]> = { claude: ["claude-code"], chatgpt: ["codex", "pi"] };

/** A bar for the share used or left, with a line where an even pace would be. */
export function Meter({
  usedPct,
  timeShare: passed,
  measure,
  height,
  theme,
}: {
  usedPct: number | null;
  timeShare: number | null;
  measure: Display["measure"];
  height: number;
  theme: Theme;
}) {
  const { border, statusSuccess, statusWarning, statusDanger } = theme.colors;
  const fill = { ok: statusSuccess, warning: statusWarning, danger: statusDanger };
  const shown = usedPct === null ? 0 : shownPct(usedPct, measure);
  const bar = (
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
  if (passed === null) return bar;
  // Outside the bar, which clips, and out of the layout, so rows keep their height.
  return (
    <View>
      {bar}
      <View
        style={{
          position: "absolute",
          top: -2,
          bottom: -2,
          left: `${measure === "used" ? passed : 100 - passed}%`,
          width: height > 3 ? 2 : 1,
          marginLeft: height > 3 ? -1 : -0.5,
          backgroundColor: theme.colors.foreground,
        }}
      />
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
  const passed = timeShare(window);
  const { sm = 13, lg = 17 } = theme.fontSize ?? {};
  const { foreground, foregroundMuted, statusWarning, statusDanger } = theme.colors;
  const old = window.observedAt < (collectedAt ?? "") && isStale(window.observedAt, now, STALE_AFTER_MS[display.staleAfter]);
  return (
    <View style={{ gap: 7 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ flexShrink: 1, color: foreground, fontSize: sm }}>{longName(window, t)}</Text>
        <Text style={{ color: window.spent === "yes" ? statusDanger : foreground, fontSize: lg, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatPct(usedPct, display.measure)}
          {usedPct === null ? null : (
            <Text style={{ color: foregroundMuted, fontSize: sm, fontWeight: "400" }}>
              {` ${t(display.measure)}`}
            </Text>
          )}
        </Text>
      </View>
      <Meter usedPct={usedPct} timeShare={passed} measure={display.measure} height={6} theme={theme} />
      <Text style={{ color: foregroundMuted, fontSize: sm }}>
        {window.spent === "unconfirmed" ? t("spent.before") : formatReset(window.resetsAt, now, language)}
      </Text>
      {usedPct === null || passed === null ? null : (
        <Text style={{ color: foregroundMuted, fontSize: sm }}>{paceNote(usedPct, passed, t)}</Text>
      )}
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

const TROUBLE = ["reopen", "silent", "failed"] as const;

/** Why the numbers may not be this host's own or may be old, if anything needs saying. */
export function SectionNote({ section, snapshot, theme }: { section: Section; snapshot: Snapshot; theme: Theme }) {
  const { t } = useMessages();
  const troubles = SPENT_BY[section.subscription].flatMap((harness) => {
    const state = TROUBLE.find((state) => state === snapshot.health?.[harness]);
    return state ? [{ harness, text: t(`health.${state}.${harness}`) }] : [];
  });
  if (troubles.length > 0) {
    return (
      <View style={{ gap: 10 }}>
        {troubles.map(({ harness, text }) => (
          <Notice key={harness} theme={theme} text={text} />
        ))}
      </View>
    );
  }
  if (section.borrowed) {
    return <Notice theme={theme} text={t("otherHosts", { name: SUBSCRIPTION_NAMES[section.subscription] })} icon="Info" />;
  }
  if (section.subscription === "claude" && !snapshot.wraps) return <Notice theme={theme} text={t("windowsHost")} />;
  return null;
}

/** The hosts by name, or null for the only one there is. */
function useHostNames(): (hostId: string | null, own: boolean, ownId: string) => HostName | null {
  const { t } = useMessages();
  const hosts = useHosts();
  return (hostId, own, ownId) => {
    if (own && hosts.length < 2) return null;
    const host = hosts.find(({ serverId }) => serverId === (own ? ownId : hostId));
    return host ? { label: host.label, online: host.status === "online" } : { label: t("otherHost"), online: true };
  };
}

/** What is used up on one model only, so that it does not read as the whole plan. */
function SpentNotice({ account, now, theme }: { account: Account; now: number; theme: Theme }) {
  const language = useMessages();
  const { t } = language;
  const spent = spentScopes(account).filter((window) => window.spent === "yes");
  const [first, ...more] = spent;
  if (!first) return null;
  const text = more.length
    ? t("spent.several", { names: spent.map(({ scope }) => scope).join(", ") })
    : t("spent.one", { name: first.scope ?? first.id, time: formatMoment(first.resetsAt ?? "", now, language) });
  return <Notice theme={theme} text={text} />;
}

/** One account's limits, in the sidebar popover and on the settings screen. */
export function AccountSection({
  account,
  hostId,
  now,
  display,
  theme,
  action,
}: {
  account: Account;
  /** The host this is shown for. */
  hostId: string;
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
  const hostNames = useHostNames();
  const hostOf = (id: string | null, own: boolean) => hostNames(id, own, hostId);
  const known = account.key ?? account.userKey;
  const firstScoped = account.windows.findIndex(({ scope }) => scope !== null);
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
        {known ? null : <Text style={{ color: foregroundMuted, fontSize: sm }}>{t("accountUnknown")}</Text>}
      </View>
      <SpentNotice account={account} now={now} theme={theme} />
      {account.windows.map((window, index) => (
        <View key={window.id} style={{ gap: 12 }}>
          {index === firstScoped && index > 0 ? (
            <Text style={{ color: foregroundMuted, fontSize: sm, fontWeight: "600" }}>{t("scopedLimits")}</Text>
          ) : null}
          <WindowSection window={window} collectedAt={collectedAt} now={now} display={display} theme={theme} />
        </View>
      ))}
      {refused ? (
        <Notice theme={theme} text={t("limitReached", { time: formatMoment(limitReached.at, now, language) })} />
      ) : null}
      {account.formatChanged ? <Notice theme={theme} text={t(`formatChanged.${subscription}`)} /> : null}
      {account.sources.length > 0 ? (
        <View style={{ gap: 4 }}>
          {account.sources.map((source) => {
            // The oldest limit on the whole plan decides, so the time never overstates freshness.
            const at = account.sources.length === 1 ? (collectedAt ?? source.observedAt) : source.observedAt;
            const old = isStale(at, now, STALE_AFTER_MS[display.staleAfter]);
            const text = [formatCollected(at, now, language), ...sourceParts(source, account, hostOf, t)].join(" · ");
            return (
              <Text key={text} style={{ color: old ? statusWarning : foregroundMuted, fontSize: sm }}>
                {text}
              </Text>
            );
          })}
        </View>
      ) : refused ? null : (
        <Text style={{ color: foregroundMuted, fontSize: sm }}>{t(`noData.${subscription}`)}</Text>
      )}
    </View>
  );
}
