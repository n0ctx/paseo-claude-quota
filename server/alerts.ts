import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { formatMoment, formatRough, shownPct, type Language } from "../shared/format.ts";
import { longName, SUBSCRIPTION_NAMES, type Translate } from "../shared/labels.ts";
import en from "../shared/locales/en.ts";
import zhCN from "../shared/locales/zh-CN.ts";
import { forecast, sameReset, type Account, type QuotaWindow } from "../shared/quota.ts";
import { viewQuota, type HostReadings } from "../shared/view.ts";
import { readJson } from "./store.ts";

/** Shares used that are worth a word. */
const LEVELS = [80, 95];
/** Limits shorter than this are used in bursts, so a forecast for them would warn too often. */
const FORECAST_ALERT_FROM_S = 86_400;
/** An older number is not news. It can turn up when Paseo starts or a session file is read again. */
const NEWS_FOR_MS = 10 * 60_000;

/** What was said about a limit in the period that ends at `resetsAt`. */
const saidSchema = z.object({ resetsAt: z.iso.datetime(), level: z.number(), short: z.boolean() });
type Said = z.infer<typeof saidSchema>;
const fileSchema = z.record(z.string(), saidSchema);

type Send = (input: PluginNotificationSendInput) => Promise<PluginNotificationSendResult>;

interface Finding {
  id: string;
  window: QuotaWindow;
  said: Said;
}

/** Notifies once for each step of each limit's period, and remembers that across restarts. */
export class QuotaAlerts {
  private readonly dataDir: string;
  private readonly send: Send;
  private readonly file: string;
  private queue = Promise.resolve();

  constructor(dataDir: string, send: Send) {
    this.dataDir = dataDir;
    this.send = send;
    this.file = path.join(dataDir, "alerts.json");
  }

  /** One at a time, so two quick readings cannot both report the same step. */
  check(host: HostReadings, staleAfterMs: number, locale: string, now = Date.now()): Promise<void> {
    this.queue = this.queue
      .then(() => this.run(host, staleAfterMs, languageOf(locale), now))
      .catch((error) => console.error("Could not send a quota alert", error));
    return this.queue;
  }

  private async run(host: HostReadings, staleAfterMs: number, language: AlertLanguage, now: number): Promise<void> {
    const parsed = fileSchema.safeParse(await readJson(this.file));
    const saved = parsed.success ? parsed.data : {};
    const open = Object.fromEntries(Object.entries(saved).filter(([, { resetsAt }]) => Date.parse(resetsAt) > now));
    const sections = viewQuota(host, [host], now);
    const listed = new Set(sections.flatMap(({ accounts }) => accounts.map(({ id }) => id)));
    for (const { accounts } of sections) {
      for (const account of accounts) {
        const label = accounts.length > 1 ? account.label : "";
        for (const { id, window, said } of account.windows.flatMap((window) => findNews(account, window, open, listed, staleAfterMs, now))) {
          try {
            // Without a key: Paseo drops a second one within a minute, and 95% can follow 80% that fast.
            const { status } = await this.send(compose(account, window, label, staleAfterMs, now, language));
            // Not shown, so the next reading may say it.
            if (status === "suppressed" || status === "rate_limited") continue;
          } catch (error) {
            console.error("Could not send a quota alert", error);
            continue;
          }
          open[id] = said;
          this.save(open);
        }
      }
    }
  }

  private save(open: Record<string, Said>): void {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(open), { mode: 0o600 });
  }
}

/** `chatgpt:user:…` or `chatgpt:pi:0`, for an account that no harness has named yet. */
const isUnnamed = (accountId: string) => accountId.split(":").length > 2;

/**
 * What was said about a limit, also under the ID the account had before a harness named it. An
 * account that is still listed keeps what was said about it to itself.
 */
function saidBefore(account: Account, window: QuotaWindow, resetsAt: string, known: Record<string, Said>, listed: ReadonlySet<string>): Said {
  const about = Object.entries(known).flatMap(([id, said]) => {
    const accountId = id.slice(0, id.indexOf("/"));
    if (id !== `${accountId}/${window.id}` || !sameReset(said.resetsAt, resetsAt)) return [];
    const renamed = accountId.startsWith(`${account.subscription}:`) && !listed.has(accountId) && (isUnnamed(accountId) || isUnnamed(account.id));
    return accountId === account.id || renamed ? [said] : [];
  });
  return { resetsAt, level: Math.max(0, ...about.map(({ level }) => level)), short: about.some(({ short }) => short) };
}

function findNews(account: Account, window: QuotaWindow, known: Record<string, Said>, listed: ReadonlySet<string>, staleAfterMs: number, now: number): Finding[] {
  const { usedPct, resetsAt, observedAt, durationSeconds } = window;
  if (usedPct === null || resetsAt === null || now - Date.parse(observedAt) > NEWS_FOR_MS) return [];
  const id = `${account.id}/${window.id}`;
  const before = saidBefore(account, window, resetsAt, known, listed);
  const level = LEVELS.findLast((level) => usedPct >= level) ?? 0;
  const long = durationSeconds !== null && durationSeconds >= FORECAST_ALERT_FROM_S;
  const short = level > 0 || (long && forecast(window, now, staleAfterMs)?.verdict === "short");
  if (level <= before.level && (!short || before.short)) return [];
  return [{ id, window, said: { resetsAt, level: Math.max(level, before.level), short: true } }];
}

interface AlertLanguage extends Language {
  t: Translate;
}

function languageOf(locale: string): AlertLanguage {
  const chinese = /^zh\b/i.test(locale);
  const messages: unknown = chinese ? zhCN : en;
  const t = (key: string, values: Record<string, unknown> = {}) => {
    const text = key.split(".").reduce((node, part) => (node as Record<string, unknown>)[part], messages);
    return String(text).replace(/{{(\w+)}}/g, (_match, name: string) => String(values[name]));
  };
  return { locale: chinese ? "zh-CN" : locale, t: t as Translate };
}

function compose(account: Account, window: QuotaWindow, label: string, staleAfterMs: number, now: number, language: AlertLanguage) {
  const { t } = language;
  const usedPct = window.usedPct ?? 0;
  const value = shownPct(usedPct, "used");
  const names = { name: SUBSCRIPTION_NAMES[account.subscription], limit: longName(window, t) };
  const ahead = forecast(window, now, staleAfterMs);
  const early = usedPct < LEVELS[0]!;
  const title = usedPct >= 100 ? t("alert.spent", names) : early ? t("alert.short", names) : t("alert.used", { ...names, value });
  const body = [
    early ? t("alert.soFar", { value }) : null,
    ahead?.verdict === "short" ? t("alert.runsOut", { time: formatRough(ahead.runsOutAt, window.durationSeconds, now, language) }) : null,
    t("alert.resets", { time: formatMoment(window.resetsAt ?? "", now, language) }),
    label || null,
  ].filter((part) => part !== null);
  return { title, body: body.join(language.locale === "zh-CN" ? "" : " ") };
}
