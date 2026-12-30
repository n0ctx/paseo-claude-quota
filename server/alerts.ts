import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { formatMoment, formatRough, shownPct, type Language } from "../shared/format.ts";
import { longName, SUBSCRIPTION_NAMES, type Translate } from "../shared/labels.ts";
import en from "../shared/locales/en.ts";
import zhCN from "../shared/locales/zh-CN.ts";
import { forecast, FORECAST_FROM_PCT, isShort, periodShare, sameReset, type Account, type QuotaWindow } from "../shared/quota.ts";
import { STALE_AFTER_MS, type AlertChoice, type Display } from "../shared/settings.ts";
import { viewQuota, type HostReadings } from "../shared/view.ts";
import { readJson } from "./store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** An older number is not news. It can turn up when Paseo starts or a session file is read again. */
const NEWS_FOR_MS = 10 * MINUTE;
/** Numbers come in whole percents, so use at an even pace would keep stepping over the line by one. */
const AHEAD_BY_PCT = 2;
/** How late a reset is still worth a word, after this computer was asleep. */
const RESET_NEWS_FOR_MS = { short: HOUR, long: 12 * HOUR };

/** A limit in the period that ends at `resetsAt`: how much was used when last seen, and what was said. */
const seenSchema = z.object({
  resetsAt: z.iso.datetime(),
  usedPct: z.number(),
  /** The highest share that was reported. */
  told: z.number(),
  /** Being ahead of an even pace was reported, and use has not fallen back since. */
  ahead: z.boolean(),
});
type Seen = z.infer<typeof seenSchema>;
type SeenById = Record<string, Seen>;
const fileSchema = z.record(z.string(), seenSchema);

type Send = (input: PluginNotificationSendInput) => Promise<PluginNotificationSendResult>;

interface OpenWindow extends QuotaWindow {
  usedPct: number;
  resetsAt: string;
}
const isOpen = (window: QuotaWindow): window is OpenWindow => window.usedPct !== null && window.resetsAt !== null;
const lengthOf = (window: QuotaWindow) => (isShort(window) ? "short" : "long");

/** Sends the notifications the user chose, and remembers across restarts what was said. */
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

  /** One at a time, so two quick readings cannot both report the same thing. */
  check(host: HostReadings, choices: Pick<Display, "alerts" | "staleAfter">, locale: string, now = Date.now()): Promise<void> {
    this.queue = this.queue
      .then(() => this.run(host, choices.alerts, STALE_AFTER_MS[choices.staleAfter], languageOf(locale), now))
      .catch((error) => console.error("Could not check the quota alerts", error));
    return this.queue;
  }

  private async run(host: HostReadings, choice: AlertChoice, staleAfterMs: number, language: AlertLanguage, now: number): Promise<void> {
    const parsed = fileSchema.safeParse(await readJson(this.file));
    const seen: SeenById = parsed.success ? parsed.data : {};
    let saved = JSON.stringify(seen);
    const save = () => {
      const text = JSON.stringify(seen);
      if (text === saved) return;
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.file, text, { mode: 0o600 });
      saved = text;
    };
    const accounts = accountsOf(host, now);
    const listed = new Set(accounts.map(({ account }) => account.id));
    // First, so what was said moves along with an account that has a new name.
    for (const { account } of accounts) for (const window of account.windows) if (isOpen(window)) adopt(seen, account, window, listed);

    const unsaid = new Set<string>();
    for (const [id, before] of Object.entries(seen)) {
      if (Date.parse(before.resetsAt) > now) continue;
      const current = accounts.flatMap(({ account }) => account.windows.map((window) => ({ id: idOf(account, window), window }))).find((entry) => entry.id === id);
      // Vendors move a reset by a second or so.
      if (current && isOpen(current.window) && sameReset(current.window.resetsAt, before.resetsAt)) continue;
      const news = resetNews(host, id, before, choice.reset, language, now);
      if (news && !(await this.said(news))) {
        unsaid.add(id);
        continue;
      }
      delete seen[id];
      save();
    }

    for (const { account, label } of accounts) {
      for (const window of account.windows) {
        if (!isOpen(window)) continue;
        const id = idOf(account, window);
        // The new period waits until the end of the old one was said.
        if (unsaid.has(id)) continue;
        const { next, percent, pace } = follow(seen[id], window, choice, now);
        seen[id] = next;
        if (!percent && !pace) continue;
        if (!(await this.said(compose(account, window, label, percent, staleAfterMs, now, language)))) continue;
        seen[id] = { ...next, told: percent ? Math.max(next.told, window.usedPct) : next.told, ahead: next.ahead || pace };
        save();
      }
    }
    save();
  }

  /** False when it was not shown, so the next look may say it. */
  private async said(input: PluginNotificationSendInput): Promise<boolean> {
    try {
      // Without a key: Paseo drops a second one within a minute, and use can pass the line again that fast.
      const { status } = await this.send(input);
      return status !== "suppressed" && status !== "rate_limited";
    } catch (error) {
      console.error("Could not send a quota alert", error);
      return false;
    }
  }
}

const idOf = (account: Account, window: QuotaWindow) => `${account.id}/${window.id}`;

/** This host's accounts, with the email of each where there are several. */
const accountsOf = (host: HostReadings, now: number) =>
  viewQuota(host, [host], now).flatMap(({ accounts }) => accounts.map((account) => ({ account, label: accounts.length > 1 ? account.label : "" })));

/** `chatgpt:user:…` or `chatgpt:pi:0`, for an account that no harness has named yet. */
const isUnnamed = (accountId: string) => accountId.split(":").length > 2;

/**
 * Moves what is known about a limit from the ID its account had before a harness named it. An
 * account that is still listed keeps its own.
 */
function adopt(seen: SeenById, account: Account, window: OpenWindow, listed: ReadonlySet<string>): void {
  const id = idOf(account, window);
  for (const [oldId, old] of Object.entries(seen)) {
    const accountId = oldId.slice(0, oldId.indexOf("/"));
    if (oldId !== `${accountId}/${window.id}` || listed.has(accountId) || !sameReset(old.resetsAt, window.resetsAt)) continue;
    if (!accountId.startsWith(`${account.subscription}:`) || !(isUnnamed(accountId) || isUnnamed(account.id))) continue;
    const own = seen[id];
    const same = own && sameReset(own.resetsAt, window.resetsAt);
    seen[id] = same ? { ...own, told: Math.max(own.told, old.told), ahead: own.ahead || old.ahead } : old;
    delete seen[oldId];
  }
}

/** What to remember about a limit now, and what there is to say about it. */
function follow(before: Seen | undefined, window: OpenWindow, choice: AlertChoice, now: number) {
  const { usedPct, resetsAt } = window;
  const known = before && sameReset(before.resetsAt, resetsAt) ? before : null;
  const even = periodShare(window, now);
  // The line may have passed the last number while nothing was looking.
  const fellBack = even !== null && Math.min(known?.usedPct ?? 0, usedPct) <= even;
  const next: Seen = { resetsAt, usedPct, told: known?.told ?? 0, ahead: known !== null && known.ahead && !fellBack };
  const length = lengthOf(window);
  // The settings speak of the plan's own limits. One model's short limit would alert with no switch to stop it.
  const news = now - Date.parse(window.observedAt) <= NEWS_FOR_MS && !(window.scope !== null && length === "short");
  const { on, at } = choice.percent[length];
  const percent = news && choice.percent.on && on && usedPct >= at && at > next.told;
  const ahead = even !== null && even >= FORECAST_FROM_PCT && (usedPct >= 100 || usedPct >= even + AHEAD_BY_PCT);
  const pace = news && choice.pace.on && choice.pace[length] && ahead && !next.ahead;
  return { next, percent, pace };
}

/** The notification for a limit whose reset time has come, or null when there is nothing to say. */
function resetNews(host: HostReadings, id: string, before: Seen, choice: AlertChoice["reset"], language: AlertLanguage, now: number) {
  const resetAt = Date.parse(before.resetsAt);
  if (!choice.on || before.usedPct <= 0) return null;
  const find = (at: number) =>
    accountsOf(host, at).flatMap(({ account, label }) => account.windows.map((window) => ({ account, label, window }))).find(({ account, window }) => idOf(account, window) === id);
  // As it was just before, because an account without an open limit is no longer listed.
  const found = find(resetAt - 1);
  // On one model it resets along with the plan's own, and one notification is enough.
  if (!found || found.window.scope !== null) return null;
  const length = lengthOf(found.window);
  if (!choice[length] || now - resetAt > RESET_NEWS_FOR_MS[length]) return null;
  // The plan has changed and no longer has this limit.
  if (accountsOf(host, now).some(({ account }) => account.id === found.account.id) && !find(now)) return null;
  const { t } = language;
  const title = t("alert.reset", { name: SUBSCRIPTION_NAMES[found.account.subscription], limit: longName(found.window, t) });
  return { title, body: sentences([t("alert.fresh"), found.label], language) };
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

const sentences = (parts: (string | null)[], { locale }: Language) => parts.filter(Boolean).join(locale === "zh-CN" ? "" : " ");

/** A share that was reached says more than the pace, so it leads when both are news. */
function compose(account: Account, window: OpenWindow, label: string, percent: boolean, staleAfterMs: number, now: number, language: AlertLanguage) {
  const { t } = language;
  const { usedPct, resetsAt, durationSeconds } = window;
  const value = shownPct(usedPct, "used");
  const names = { name: SUBSCRIPTION_NAMES[account.subscription], limit: longName(window, t) };
  const end = forecast(window, now, staleAfterMs);
  const title = usedPct >= 100 ? t("alert.spent", names) : percent ? t("alert.used", { ...names, value }) : t("alert.pace", names);
  const body = [
    percent || usedPct >= 100 ? null : t("alert.soFar", { value, even: Math.round(periodShare(window, now) ?? 0) }),
    end?.verdict === "short" ? t("alert.runsOut", { time: formatRough(end.runsOutAt, durationSeconds, now, language) }) : null,
    t("alert.resets", { time: formatMoment(resetsAt, now, language) }),
    label,
  ];
  return { title, body: sentences(body, language) };
}
