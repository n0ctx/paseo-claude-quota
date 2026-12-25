import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { STALE_AFTER_MS, type Display } from "../shared/settings.ts";
import type { QuotaWindow } from "../shared/snapshot.ts";
import { AccountSection, hostNote, ICON, Meter, Notice, type Theme } from "./account.tsx";
import { formatRowValue, isStale } from "./format.ts";
import { useMessages } from "./messages.ts";
import { useDisplay, useNow, useSnapshot, usedNow } from "./state.ts";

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
  const usedPct = usedNow(window, now);
  const text = { fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums" as const] };
  return (
    <View style={{ minWidth: 46, gap: 3 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 5 }}>
        <Text style={{ ...text, color: theme.colors.foregroundMuted }}>{t(`limits.${window.id}_short`)}</Text>
        <Text style={{ ...text, color: theme.colors.foreground }}>{formatRowValue(usedPct, window.resetsAt, now, display.measure)}</Text>
      </View>
      <Meter usedPct={usedPct} measure={display.measure} height={3} theme={theme} />
    </View>
  );
}

export function createQuotaRow(openSettings: () => void) {
  function QuotaPopover({ theme, host, layout, close }: PluginPopoverProps) {
    const { t } = useMessages();
    const snapshot = useSnapshot();
    const display = useDisplay(host.id);
    const now = useNow();
    if (!snapshot || !display) return null;
    const note = hostNote(snapshot);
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
        {note ? <Notice theme={theme} text={t(note)} icon={snapshot.borrowed ? "Info" : undefined} /> : null}
        {snapshot.accounts.map((account, index) => (
          <View key={account.key} style={{ gap: 18 }}>
            {index > 0 ? <View style={{ height: 1, backgroundColor: theme.colors.border }} /> : null}
            <AccountSection
              account={account}
              now={now}
              display={display}
              theme={theme}
              action={index === 0 ? settingsButton : null}
            />
          </View>
        ))}
        {snapshot.builtIn.status === "active" ? (
          <Notice theme={theme} text={t("builtInActive")}>
            <Pressable accessibilityRole="link" hitSlop={8} onPress={showSettings}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.sm ?? 13,
                  textDecorationLine: "underline",
                }}
              >
                {t("turnOffInSettings")}
              </Text>
            </Pressable>
          </Notice>
        ) : null}
      </ScrollView>
    );
  }

  return function QuotaRow({ theme, host, openPopover }: PluginSidebarItemProps) {
    const snapshot = useSnapshot();
    const display = useDisplay(host.id);
    const now = useNow();
    if (!snapshot?.accounts.length || !display) return null;
    // The row names no account, so it only shows the one new sessions run on.
    const account = snapshot.accounts.find(({ signedIn }) => signedIn);
    const windows = (account?.windows ?? []).filter(
      ({ id }) => display.sidebarLimits === "both" || display.sidebarLimits === id,
    );
    const stale = isStale(account?.collectedAt ?? null, now, STALE_AFTER_MS[display.staleAfter]);
    return (
      <SidebarRow
        icon={ICON}
        label="Claude"
        onPress={() => openPopover(QuotaPopover)}
        trailing={
          windows.length ? (
            <View style={{ flexDirection: "row", gap: 10, opacity: stale ? 0.6 : 1 }}>
              {windows.map((window) => (
                <RowMeter key={window.id} window={window} now={now} display={display} theme={theme} />
              ))}
            </View>
          ) : undefined
        }
      />
    );
  };
}
