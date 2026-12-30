import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Children, useState, type ReactNode } from "react";
import { View } from "react-native";
import { displaySettings, type AlertChoice } from "../shared/settings.ts";
import { hasOnlyLongLimits } from "../shared/view.ts";
import type { Theme } from "./account.tsx";
import { useMessages } from "./messages.ts";
import { Slider } from "./slider.tsx";
import type { Quota } from "./state.ts";

type Length = "short" | "long";

/** What a switch turns on, on a tinted band under it, as in Paseo's own settings. */
function Band({ children, theme }: { children: ReactNode; theme: Theme }) {
  return (
    <View style={{ backgroundColor: theme.colors.surface0 }}>
      {Children.map(children, (child) => (
        <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border }}>{child}</View>
      ))}
    </View>
  );
}

function PercentRow({
  label,
  choice,
  onChange,
  disabled,
  theme,
}: {
  label: string;
  choice: AlertChoice["percent"]["short"];
  onChange(next: AlertChoice["percent"]["short"]): Promise<unknown>;
  disabled: boolean;
  theme: Theme;
}) {
  const { t } = useMessages();
  /** The value under the finger, and then until it is saved. */
  const [draft, setDraft] = useState<number | null>(null);
  const at = draft ?? choice.at;
  const text = t("settings.alertPercentAt", { value: at });
  const commit = async (next: number) => {
    setDraft(next);
    if (next !== choice.at) await onChange({ ...choice, at: next });
    setDraft(null);
  };
  return (
    <View>
      <SettingsSwitch
        label={label}
        hint={choice.on ? text : undefined}
        value={choice.on}
        onValueChange={(on) => void onChange({ ...choice, on })}
        disabled={disabled}
      />
      {choice.on ? (
        <View style={{ paddingHorizontal: 16, marginTop: -8, paddingBottom: 8 }}>
          <Slider value={at} min={1} max={99} label={label} text={text} onPreview={setDraft} onCommit={(next) => void commit(next)} disabled={false} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}

/** Three kinds of alerts, each with a switch of its own and one for each length of limit. */
export function AlertSection({ quota, theme }: { quota: Quota | null; theme: Theme }) {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  if (settings.status !== "ready") return null;
  const { values, revision, saving, saveError } = settings;
  const { alerts } = values;
  // A plan without a short limit has nothing to set for one. The saved choice stays, in case it gets one.
  const lengths: Length[] = quota && hasOnlyLongLimits(quota.snapshot, quota.now) ? ["long"] : ["short", "long"];
  const names: Record<Length, string> = { short: t("limits.hours", { value: 5 }), long: t("limits.week") };
  const change = (next: Partial<AlertChoice>) => settings.save({ ...values, alerts: { ...alerts, ...next } }, revision);
  const timed = (kind: "reset" | "pace") =>
    lengths.map((length) => (
      <SettingsSwitch
        key={length}
        label={names[length]}
        value={alerts[kind][length]}
        onValueChange={(on) => void change({ [kind]: { ...alerts[kind], [length]: on } })}
        disabled={saving}
      />
    ));
  return (
    <SettingsSection title={t("settings.alerts")}>
      <SettingsCard>
        <View>
          <SettingsSwitch
            label={t("settings.alertPercent")}
            hint={t("settings.alertPercentHint")}
            error={saveError}
            value={alerts.percent.on}
            onValueChange={(on) => void change({ percent: { ...alerts.percent, on } })}
            disabled={saving}
          />
          {alerts.percent.on ? (
            <Band theme={theme}>
              {lengths.map((length) => (
                <PercentRow
                  key={length}
                  label={names[length]}
                  choice={alerts.percent[length]}
                  onChange={(next) => change({ percent: { ...alerts.percent, [length]: next } })}
                  disabled={saving}
                  theme={theme}
                />
              ))}
            </Band>
          ) : null}
        </View>
        <View>
          <SettingsSwitch
            label={t("settings.alertReset")}
            hint={t("settings.alertResetHint")}
            value={alerts.reset.on}
            onValueChange={(on) => void change({ reset: { ...alerts.reset, on } })}
            disabled={saving}
          />
          {alerts.reset.on ? <Band theme={theme}>{timed("reset")}</Band> : null}
        </View>
        <View>
          <SettingsSwitch
            label={t("settings.alertPace")}
            hint={t("settings.alertPaceHint")}
            value={alerts.pace.on}
            onValueChange={(on) => void change({ pace: { ...alerts.pace, on } })}
            disabled={saving}
          />
          {alerts.pace.on ? <Band theme={theme}>{timed("pace")}</Band> : null}
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}
