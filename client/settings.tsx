import { usePaseo, useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { isolatedCommand } from "../shared/launch-command.ts";
import { displaySettings, type Display } from "../shared/settings.ts";
import { deleteReadings, type Snapshot } from "../shared/snapshot.ts";
import { AccountSection, hostNote, Notice, type Theme } from "./account.tsx";
import { useMessages } from "./messages.ts";
import type { MergedSnapshot } from "./newest.ts";
import { useDisplay, useNow, useSnapshot } from "./state.ts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The same view as the sidebar popover, so a change below shows its effect at once. */
function Reading({ snapshot, display, theme }: { snapshot: MergedSnapshot; display: Display; theme: Theme }) {
  const { t } = useMessages();
  const note = hostNote(snapshot);
  const now = useNow();
  return (
    <SettingsSection title={t("settings.reading")}>
      <SettingsCard>
        {note ? (
          <View style={{ padding: 16 }}>
            <Notice theme={theme} text={t(note)} icon={snapshot.borrowed ? "Info" : undefined} />
          </View>
        ) : null}
        {snapshot.accounts.length > 0 ? (
          snapshot.accounts.map((account) => (
            <View key={account.key} style={{ padding: 16 }}>
              <AccountSection account={account} now={now} display={display} theme={theme} />
            </View>
          ))
        ) : (
          <Text style={{ padding: 16, color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
            {t("noAccount")}
          </Text>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

function DisplaySection() {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    const damaged = settings.status === "invalid";
    return (
      <SettingsSection title={t("settings.display")}>
        <SettingsCard>
          <SettingsAction
            label={t(damaged ? "settings.invalid" : "settings.loadFailed")}
            error={settings.saveError ?? settings.error}
            actionLabel={t(damaged ? "settings.reset" : "settings.retry")}
            onPress={() => void (damaged ? settings.reset() : settings.reload())}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const { values, revision, saving, saveError } = settings;
  const change = (next: Partial<Display>) => void settings.save({ ...values, ...next }, revision);
  return (
    <SettingsSection title={t("settings.display")}>
      <SettingsCard>
        <SettingsSelect
          label={t("settings.sidebarLimits")}
          error={saveError}
          value={values.sidebarLimits}
          options={[
            { value: "both", label: t("settings.both") },
            { value: "five_hour", label: t("limits.five_hour") },
            { value: "seven_day", label: t("limits.seven_day") },
          ]}
          onValueChange={(sidebarLimits) => change({ sidebarLimits })}
          disabled={saving}
        />
        <SettingsSelect
          label={t("settings.measure")}
          hint={t("settings.measureHint")}
          value={values.measure}
          options={[
            { value: "used", label: t("settings.measureUsed") },
            { value: "left", label: t("settings.measureLeft") },
          ]}
          onValueChange={(measure) => change({ measure })}
          disabled={saving}
        />
        <SettingsSelect
          label={t("settings.staleAfter")}
          hint={t("settings.staleAfterHint")}
          value={values.staleAfter}
          options={[
            { value: "30m", label: t("settings.after30m") },
            { value: "1h", label: t("settings.after1h") },
            { value: "3h", label: t("settings.after3h") },
            { value: "12h", label: t("settings.after12h") },
          ]}
          onValueChange={(staleAfter) => change({ staleAfter })}
          disabled={saving}
        />
        <SettingsSwitch
          label={t("settings.showEmail")}
          hint={t("settings.showEmailHint")}
          value={values.showEmail}
          onValueChange={(showEmail) => change({ showEmail })}
          disabled={saving}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function BuiltInRow({ snapshot }: { snapshot: Snapshot | null }) {
  const { t } = useMessages();
  const paseo = usePaseo();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = t("settings.builtIn");
  if (!snapshot) return <SettingsRow label={label} hint={t("settings.builtInUnknown")} />;
  const { status, providers } = snapshot.builtIn;
  if (status === "off" || done) return <SettingsRow label={label} hint={t("settings.builtInOff")} />;
  const state = t(status === "active" ? "settings.builtInActive" : "settings.builtInUsageOff");
  if (providers.length === 0) {
    return <SettingsRow label={label} hint={`${state} ${t("settings.claudeDisabled")}`} />;
  }
  // Nothing replaces the built-in numbers on a host the plugin cannot collect from.
  if (!snapshot.collects) return <SettingsRow label={label} hint={state} />;

  const turnOff = async () => {
    setBusy(true);
    setError(null);
    try {
      const { config } = await paseo.config.get();
      const commandOf = (id: string) => {
        const command = config.providers[id]?.command;
        return Array.isArray(command) ? command.map(String) : undefined;
      };
      const changes = providers.map((id) => [
        id,
        { command: isolatedCommand(commandOf(id) ?? commandOf("claude")) },
      ]);
      await paseo.config.patch({ providers: Object.fromEntries(changes) });
      setDone(true);
      toast.show(t("settings.turnedOff"), { variant: "success" });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsAction
      label={label}
      hint={`${state} ${t("settings.turnOffHint")}`}
      error={error}
      actionLabel={t("settings.turnOff")}
      onPress={() => void turnOff()}
      disabled={busy}
    />
  );
}

function SavedRow() {
  const { t } = useMessages();
  const remove = useRpc(deleteReadings);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onPress = async () => {
    setBusy(true);
    setError(null);
    try {
      await remove({});
      toast.show(t("settings.deleted"), { variant: "success" });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsAction
      label={t("settings.saved")}
      hint={t("settings.savedHint")}
      error={error}
      actionLabel={t("settings.delete")}
      onPress={() => void onPress()}
      disabled={busy}
    />
  );
}

export function SettingsScreen({ theme, host }: PluginSurfaceProps) {
  const { t } = useMessages();
  const snapshot = useSnapshot();
  const display = useDisplay(host.id);
  return (
    <View>
      {snapshot && display ? (
        <Reading snapshot={snapshot} display={display} theme={theme} />
      ) : null}
      <DisplaySection />
      <SettingsSection title={t("settings.source")}>
        <SettingsCard>
          <BuiltInRow snapshot={snapshot} />
          <SavedRow />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
