import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Children, useEffect, useRef, useState, type ReactNode } from "react";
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

type Edit = (alerts: AlertChoice) => AlertChoice;
type Ready = Extract<ReturnType<typeof useSettings<typeof displaySettings.schema>>, { status: "ready" }>;

/**
 * The choice as it will be, and a way to change it at any time. One save runs at a time, because
 * Paseo refuses one that is based on an older state. Changes made meanwhile go into the next.
 */
function useAlertChoice({ values, revision, save }: Ready): [AlertChoice, (edit: Edit) => void] {
  const [edits, setEdits] = useState<readonly Edit[]>([]);
  const running = useRef(false);
  /** The state that was saved over. Until it is replaced, there is nothing newer to build on. */
  const replaced = useRef<string | null>(null);
  const shown = edits.reduce((alerts, edit) => edit(alerts), values.alerts);
  useEffect(() => {
    if (edits.length === 0 || running.current || replaced.current === revision) return;
    if (JSON.stringify(shown) === JSON.stringify(values.alerts)) return setEdits([]);
    running.current = true;
    replaced.current = revision;
    void save({ ...values, alerts: shown }, revision).then((saved) => {
      running.current = false;
      if (!saved) replaced.current = null;
      // Kept until the saved state arrives. After a failure, what is really set shows again.
      setEdits((current) => (saved ? [...current] : []));
    });
  });
  return [shown, (edit) => setEdits((current) => [...current, edit])];
}

function PercentRow({
  label,
  choice,
  onChange,
  theme,
}: {
  label: string;
  choice: AlertChoice["percent"]["short"];
  onChange(next: Partial<AlertChoice["percent"]["short"]>): void;
  theme: Theme;
}) {
  const { t } = useMessages();
  /** The value under the finger. */
  const [draft, setDraft] = useState<number | null>(null);
  const at = draft ?? choice.at;
  const text = t("settings.alertPercentAt", { value: at });
  const commit = (next: number) => {
    onChange({ at: next });
    setDraft(null);
  };
  return (
    <View>
      <SettingsSwitch label={label} hint={choice.on ? text : undefined} value={choice.on} onValueChange={(on) => onChange({ on })} />
      {choice.on ? (
        <View style={{ paddingHorizontal: 16, marginTop: -8, paddingBottom: 8 }}>
          <Slider value={at} min={1} max={99} label={label} text={text} onPreview={setDraft} onCommit={commit} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}

export function AlertSection({ quota, theme }: { quota: Quota | null; theme: Theme }) {
  const settings = useSettings(displaySettings);
  return settings.status === "ready" ? <Alerts settings={settings} quota={quota} theme={theme} /> : null;
}

/** Three kinds of alerts, each with a switch of its own and one for each length of limit. */
function Alerts({ settings, quota, theme }: { settings: Ready; quota: Quota | null; theme: Theme }) {
  const { t } = useMessages();
  const [alerts, change] = useAlertChoice(settings);
  // A plan without a short limit has nothing to set for one. The saved choice stays, in case it gets one.
  const lengths: Length[] = quota && hasOnlyLongLimits(quota.snapshot, quota.now) ? ["long"] : ["short", "long"];
  const names: Record<Length, string> = { short: t("limits.hours", { value: 5 }), long: t("limits.week") };
  const master = (kind: keyof AlertChoice) => ({
    value: alerts[kind].on,
    onValueChange: (on: boolean) => change((now) => ({ ...now, [kind]: { ...now[kind], on } })),
  });
  const timed = (kind: "reset" | "pace") =>
    lengths.map((length) => (
      <SettingsSwitch
        key={length}
        label={names[length]}
        value={alerts[kind][length]}
        onValueChange={(on) => change((now) => ({ ...now, [kind]: { ...now[kind], [length]: on } }))}
      />
    ));
  return (
    <SettingsSection title={t("settings.alerts")}>
      <SettingsCard>
        <View>
          <SettingsSwitch label={t("settings.alertPercent")} hint={t("settings.alertPercentHint")} error={settings.saveError} {...master("percent")} />
          {alerts.percent.on ? (
            <Band theme={theme}>
              {lengths.map((length) => (
                <PercentRow
                  key={length}
                  label={names[length]}
                  choice={alerts.percent[length]}
                  onChange={(next) => change((now) => ({ ...now, percent: { ...now.percent, [length]: { ...now.percent[length], ...next } } }))}
                  theme={theme}
                />
              ))}
            </Band>
          ) : null}
        </View>
        <View>
          <SettingsSwitch label={t("settings.alertReset")} hint={t("settings.alertResetHint")} {...master("reset")} />
          {alerts.reset.on ? <Band theme={theme}>{timed("reset")}</Band> : null}
        </View>
        <View>
          <SettingsSwitch label={t("settings.alertPace")} hint={t("settings.alertPaceHint")} {...master("pace")} />
          {alerts.pace.on ? <Band theme={theme}>{timed("pace")}</Band> : null}
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}
