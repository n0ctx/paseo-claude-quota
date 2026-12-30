import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import { timeShare, type QuotaWindow, type Subscription } from "../shared/quota.ts";
import { STALE_AFTER_MS, type Display } from "../shared/settings.ts";
import type { Section } from "../shared/view.ts";
import { AccountSection, ICONS, Meter, SectionNote, type Theme } from "./account.tsx";
import { formatRowValue, isStale } from "../shared/format.ts";
import { rowWindows, shortName, spentScopes, SUBSCRIPTION_NAMES } from "../shared/labels.ts";
import { useMessages } from "./messages.ts";
import { PinButton } from "./pin.tsx";
import { useDisplay, useQuota, useSharedLanguage } from "./state.ts";

function RowMeter({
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
  const { t } = useMessages();
  const { usedPct } = window;
  const passed = timeShare(window, now, STALE_AFTER_MS[display.staleAfter]);
  const text = { fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums" as const] };
  return (
    <View style={{ minWidth: 46, gap: 3 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 5 }}>
        <Text style={{ ...text, color: theme.colors.foregroundMuted }}>{shortName(window, t)}</Text>
        <Text style={{ ...text, color: theme.colors.foreground }}>
          {formatRowValue(usedPct, window.resetsAt, now, display.measure)}
        </Text>
      </View>
      <Meter usedPct={usedPct} timeShare={passed} measure={display.measure} height={3} theme={theme} />
    </View>
  );
}

function createPopover(subscription: Subscription, openSettings: () => void): ComponentType<PluginPopoverProps> {
  return function QuotaPopover({ theme, host, layout, close }) {
    const { t } = useMessages();
    const display = useDisplay(host.id);
    const quota = useQuota(display?.pinned);
    const section = quota?.sections.find((candidate) => candidate.subscription === subscription);
    if (!quota || !section || !display) return null;
    const showSettings = () => {
      close();
      openSettings();
    };
    const settingsButton = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("openSettings")}
        hitSlop={12}
        onPress={showSettings}
      >
        <Icon name="Settings2" size={16} color={theme.colors.foregroundMuted} />
      </Pressable>
    );
    return (
      <ScrollView
        style={{ width: layout.compact ? "100%" : 300 }}
        contentContainerStyle={{ padding: 16, gap: 18 }}
      >
        <SectionNote section={section} snapshot={quota.snapshot} theme={theme} />
        {section.accounts.map((account, index) => (
          <View key={account.id} style={{ gap: 18 }}>
            {index > 0 ? <View style={{ height: 1, backgroundColor: theme.colors.border }} /> : null}
            <AccountSection
              account={account}
              hostId={host.id}
              now={quota.now}
              display={display}
              theme={theme}
              action={
                <>
                  <PinButton account={account} section={section} theme={theme} />
                  {index === 0 ? settingsButton : null}
                </>
              }
            />
          </View>
        ))}
      </ScrollView>
    );
  };
}

/** One sign for any number of used-up limits on single models. The bars stay those of the whole plan. */
function SpentIcon({ windows, theme }: { windows: QuotaWindow[]; theme: Theme }) {
  const { t } = useMessages();
  const spent = spentScopes({ windows });
  if (spent.length === 0) return null;
  const { statusWarning, foregroundMuted } = theme.colors;
  const certain = spent.some((window) => window.spent === "yes");
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={t(certain ? "spent.icon" : "spent.before")} style={{ justifyContent: "center" }}>
      <Icon name="TriangleAlert" size={13} color={certain ? statusWarning : foregroundMuted} />
    </View>
  );
}

function SubscriptionRow({
  section: { subscription, current },
  now,
  display,
  theme,
  onPress,
}: {
  section: Section;
  now: number;
  display: Display;
  theme: Theme;
  onPress(): void;
}) {
  const windows = rowWindows(current?.windows ?? [], display.sidebarLimits);
  const stale = isStale(current?.collectedAt ?? null, now, STALE_AFTER_MS[display.staleAfter]);
  return (
    <SidebarRow
      id={subscription}
      icon={ICONS[subscription]}
      label={SUBSCRIPTION_NAMES[subscription]}
      onPress={onPress}
      trailing={
        windows.length ? (
          <View style={{ flexDirection: "row", gap: 10, opacity: stale ? 0.6 : 1 }}>
            <SpentIcon windows={current?.windows ?? []} theme={theme} />
            {windows.map((window) => (
              <RowMeter key={window.id} window={window} now={now} display={display} theme={theme} />
            ))}
          </View>
        ) : undefined
      }
    />
  );
}

/** One row for each subscription that has something to show. */
export function createQuotaRows(openSettings: () => void) {
  const popovers = {
    claude: createPopover("claude", openSettings),
    chatgpt: createPopover("chatgpt", openSettings),
  };
  return function QuotaRows({ theme, host, openPopover }: PluginSidebarItemProps) {
    const display = useDisplay(host.id);
    const quota = useQuota(display?.pinned);
    useSharedLanguage();
    if (!quota || !display) return null;
    return (
      <>
        {quota.sections.map((section) => (
          <SubscriptionRow
            key={section.subscription}
            section={section}
            now={quota.now}
            display={display}
            theme={theme}
            onPress={() => openPopover(popovers[section.subscription])}
          />
        ))}
      </>
    );
  };
}
