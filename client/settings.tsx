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
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { commandChanges, isLoaded } from "../shared/launch-command.ts";
import { HARNESSES, type Harness } from "../shared/quota.ts";
import { displaySettings, type Display } from "../shared/settings.ts";
import { deleteReadings, recheck, type Snapshot } from "../shared/snapshot.ts";
import { AccountSection, SectionNote, type Theme } from "./account.tsx";
import { formatCollected } from "../shared/format.ts";
import { HARNESS_NAMES } from "../shared/labels.ts";
import { useMessages } from "./messages.ts";
import { PinButton } from "./pin.tsx";
import { useDisplay, useQuota, type Quota } from "./state.ts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const PROVIDER_IDS: Record<Harness, string> = { "claude-code": "claude", codex: "codex", pi: "pi" };
/** Named so that a missing row does not look like a fault. */
const UNSUPPORTED = [
  { id: "antigravity", name: "Antigravity" },
  { id: "copilot", name: "GitHub Copilot" },
  { id: "grok", name: "Grok Build" },
  { id: "kimi", name: "Kimi Code" },
  { id: "opencode", name: "OpenCode" },
];

/** What Paseo last found on this host. Null until known, and when it cannot be read. */
function useInstalled(): ReadonlySet<string> | null {
  const paseo = usePaseo();
  const [installed, setInstalled] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    let current = true;
    paseo.providers.snapshot().then(
      ({ entries }) => {
        // "unavailable" covers both not installed and turned off in Paseo. A failing one is installed.
        const found = entries.filter(({ status }) => status !== "unavailable");
        if (current) setInstalled(new Set(found.map(({ provider }) => provider)));
      },
      (error) => console.error("Could not list the installed harnesses", error),
    );
    return () => void (current = false);
  }, [paseo]);
  return installed;
}

/** The same view as the sidebar popover, so a change below shows its effect at once. */
function Readings({ quota, display, hostId, theme }: { quota: Quota; display: Display; hostId: string; theme: Theme }) {
  const { t } = useMessages();
  const { snapshot, sections, now } = quota;
  const muted = { padding: 16, color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  return (
    <SettingsSection title={t("settings.reading")}>
      {sections.map((section) => (
        <SettingsCard key={section.subscription}>
          {section.borrowed ? (
            <View style={{ paddingHorizontal: 16, paddingTop: 16 }}>
              <SectionNote section={section} snapshot={{ ...snapshot, health: undefined }} theme={theme} />
            </View>
          ) : null}
          {section.accounts.map((account) => (
            <View key={account.id} style={{ padding: 16 }}>
              <AccountSection
                account={account}
                hostId={hostId}
                now={now}
                display={display}
                theme={theme}
                action={<PinButton account={account} section={section} theme={theme} />}
              />
            </View>
          ))}
        </SettingsCard>
      ))}
      {sections.length === 0 ? (
        <SettingsCard>
          <Text style={muted}>{t("nothingYet")}</Text>
        </SettingsCard>
      ) : null}
    </SettingsSection>
  );
}

/** The harnesses Paseo found on this host, with a switch for each one that reports quota. */
function HarnessSection({ quota }: { quota: Quota | null }) {
  const language = useMessages();
  const { t } = language;
  const settings = useSettings(displaySettings);
  const installed = useInstalled();
  if (settings.status !== "ready") return null;
  const { values, revision, saving, saveError } = settings;
  const seenAt = (harness: Harness) => {
    const own = quota?.snapshot.readings.filter((reading) => reading.harness === harness) ?? [];
    return own.flatMap(({ windows }) => windows.map((w) => w.observedAt)).sort().at(-1) ?? null;
  };
  // One that is off has no readings here, and must stay to be turned on again.
  const supported = HARNESSES.filter(
    (harness) => !values.harnesses[harness] || seenAt(harness) || !installed || installed.has(PROVIDER_IDS[harness]),
  );
  const others = UNSUPPORTED.filter(({ id }) => installed?.has(id));
  if (supported.length === 0 && others.length === 0) return null;
  const hint = (harness: Harness) => {
    if (!values.harnesses[harness]) return t("settings.harnessOff");
    const state = quota?.snapshot.health?.[harness];
    if (state === "unsupported") return t("settings.harnessWindows");
    const at = seenAt(harness);
    const reading = at ? formatCollected(at, quota?.now ?? 0, language) : t("settings.harnessWaiting");
    if (state === "reopen" || state === "silent" || state === "failed") return t("settings.harnessOn", { reading, about: t(`health.${state}.${harness}`) });
    return t("settings.harnessOn", { reading, about: t(`settings.about.${harness}`) });
  };
  return (
    <SettingsSection title={t("settings.harnesses")}>
      <SettingsCard>
        {supported.map((harness, index) => (
          <SettingsSwitch
            key={harness}
            label={HARNESS_NAMES[harness]}
            hint={hint(harness)}
            error={index === 0 ? saveError : undefined}
            value={values.harnesses[harness]}
            onValueChange={(on) => void settings.save({ ...values, harnesses: { ...values.harnesses, [harness]: on } }, revision)}
            disabled={saving}
          />
        ))}
        {others.map(({ id, name }) => (
          <SettingsRow key={id} label={name} hint={t("settings.unsupported")} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Collecting from sessions outside Paseo, which puts one file in the harness's own folder. */
function TerminalSection({ quota }: { quota: Quota | null }) {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  const installed = useInstalled();
  if (settings.status !== "ready") return null;
  const { values, revision, saving } = settings;
  const shown = (["claude-code", "pi"] as const).filter(
    (harness) => values.harnesses[harness] && (values.terminals[harness] || !installed || installed.has(PROVIDER_IDS[harness])),
  );
  if (shown.length === 0) return null;
  return (
    <SettingsSection title={t("settings.terminals")}>
      <SettingsCard>
        {shown.map((harness) => {
          const state = quota?.snapshot.terminals?.[harness];
          const on = values.terminals[harness];
          return (
            <SettingsSwitch
              key={harness}
              label={t("settings.terminal", { name: HARNESS_NAMES[harness] })}
              hint={t(`settings.terminalHint.${harness}`)}
              error={on && (state === "failed" || state === "foreign") ? t(`settings.terminalError.${state}`) : undefined}
              value={on}
              onValueChange={(next) => void settings.save({ ...values, terminals: { ...values.terminals, [harness]: next } }, revision)}
              disabled={saving}
            />
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

function AlertSection() {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  if (settings.status !== "ready") return null;
  const { values, revision, saving } = settings;
  return (
    <SettingsSection title={t("settings.alerts")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("settings.alertsSwitch")}
          hint={t("settings.alertsHint")}
          value={values.alerts}
          onValueChange={(alerts) => void settings.save({ ...values, alerts }, revision)}
          disabled={saving}
        />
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
            { value: "shortest", label: t("settings.shortest") },
            { value: "longest", label: t("settings.longest") },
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
  const refresh = useRpc(recheck);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = t("settings.builtIn");
  if (!snapshot) return <SettingsRow label={label} hint={t("settings.builtInUnknown")} />;
  const { status, providers, restorable } = snapshot.builtIn;
  const on = status !== "off";
  const state = {
    active: t("settings.builtInActive"),
    "usage-off": t("settings.builtInUsageOff"),
    off: t("settings.builtInOff"),
  }[status];
  const targets = on ? providers : restorable;
  if (targets.length === 0) {
    return <SettingsRow label={label} hint={on ? `${state} ${t("settings.claudeDisabled")}` : t("settings.builtInCustom")} />;
  }

  const change = async () => {
    setBusy(true);
    setError(null);
    try {
      const { config } = await paseo.config.get();
      const commandOf = (id: string) => {
        const command = config.providers[id]?.command;
        return Array.isArray(command) ? command.map(String) : undefined;
      };
      const { commands } = await refresh({});
      if (commands && !isLoaded(targets, commandOf, commands)) throw new Error(t("settings.builtInReload"));
      await paseo.config.patch({ providers: commandChanges(!on, targets, commandOf) });
      await refresh({});
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSwitch
      label={label}
      hint={`${state} ${t("settings.builtInHint")}`}
      error={error}
      value={on}
      onValueChange={() => void change()}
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
  const display = useDisplay(host.id);
  const quota = useQuota(display?.pinned);
  return (
    <View>
      {quota && display ? <Readings quota={quota} display={display} hostId={host.id} theme={theme} /> : null}
      <HarnessSection quota={quota} />
      <TerminalSection quota={quota} />
      <AlertSection />
      <DisplaySection />
      <SettingsSection title={t("settings.source")}>
        <SettingsCard>
          <BuiltInRow snapshot={quota?.snapshot ?? null} />
          <SavedRow />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
