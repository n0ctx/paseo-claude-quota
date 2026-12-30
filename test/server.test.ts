import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { defaultDisplay, type Display } from "../shared/settings.ts";

type Hook = (event: { request: object }, context: object) => Promise<{ wrap?: unknown; provider?: string } | undefined>;
type State = { status: "ready"; values: Display } | { status: "invalid" };
const ready = (harnesses: Partial<Display["harnesses"]> = {}) => ({
  status: "ready" as const,
  values: { ...defaultDisplay, harnesses: { ...defaultDisplay.harnesses, ...harnesses } },
}) satisfies State;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (used: number, resetsIn = 86_400) =>
  `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: { limit_id: "codex", plan_type: "plus", primary: { used_percent: used, window_minutes: 10_080, resets_at: Date.now() / 1000 + resetsIn } },
    },
  })}\n`;

/** The plugin's server half in a Paseo that has only what these tests need. */
async function start(t: TestContext, first: State | Error, home = mkdtempSync(path.join(tmpdir(), "server-"))) {
  const dataDir = path.join(home, "plugin-data", "claude-quota");
  const sessions = path.join(home, "codex", "sessions");
  for (const directory of [dataDir, sessions]) mkdirSync(directory, { recursive: true });
  const session = path.join(sessions, "rollout-a.jsonl");
  const id = { id: "a", timestamp: new Date().toISOString(), model_provider: "openai", creator_account_id: "a" };
  if (!existsSync(session)) writeFileSync(session, `${JSON.stringify({ timestamp: id.timestamp, type: "session_meta", payload: id })}\n`);
  // HOME too, because the plugin can add files to harness folders there.
  Object.assign(process.env, { HOME: home, PASEO_HOME: home, CODEX_HOME: path.join(home, "codex") });
  let state = first;
  const listeners = new Set<() => void>();
  const sent: object[] = [];
  const handlers = new Map<string, (input: object) => unknown>();
  const hooks = new Map<string, Hook>();
  const sources = new Map<string, { discover(scope: object): Promise<object[]> }>();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => {
        if (state instanceof Error) throw state;
        return state;
      },
      subscribe: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)),
    }),
    addHook: (name: string, run: Hook) => hooks.set(name, run),
    registerUsageSource: (source: { id: string; discover(scope: object): Promise<object[]> }) => sources.set(source.id, source),
    handle: ({ name }: { name: string }, run: (input: object) => unknown) => handlers.set(name, run),
    notifications: { send: async (input: object) => (sent.push(input), { status: "sent", notificationId: "n" }) },
  } as unknown as PluginServerContext) as () => void;
  t.after(stop);
  await wait(200);
  return {
    sent,
    call: (name: string, input: object) => handlers.get(name)!(input),
    home,
    dataDir,
    session,
    stop,
    open: (provider: string, entries: object[] | Error = []) =>
      hooks.get("agent.open.before")!(
        { request: { provider, purpose: "interactive", agentId: "a", env: {} } },
        { paseo: { providers: { snapshot: async () => (entries instanceof Error ? Promise.reject(entries) : { entries }) } } },
      ),
    chatgpt: () => sources.get("chatgpt-quota")!.discover({ kind: "global" }),
    choose: async (next: State | Error) => {
      state = next;
      for (const listener of listeners) listener();
      await wait(200);
    },
  };
}

test("sessions open when the settings cannot be read", async (t) => {
  const s = await start(t, new Error("EACCES"));
  for (const provider of ["claude", "pi", "opencode"]) assert.equal(await s.open(provider), undefined);
});

test("a harness that is off stays off when the settings become invalid", async (t) => {
  const s = await start(t, ready({ "claude-code": false }));
  await s.choose({ status: "invalid" });
  assert.ok(existsSync(path.join(s.dataDir, "off-claude-code")));
  assert.equal(await s.open("claude"), undefined);
  await s.choose(ready());
  assert.ok(!existsSync(path.join(s.dataDir, "off-claude-code")));
  assert.ok((await s.open("claude"))?.wrap);
});

test("Codex is not read once it is off, also when that cannot be noted on disk", async (t) => {
  const s = await start(t, ready());
  chmodSync(s.dataDir, 0o500);
  await s.choose(ready({ codex: false }));
  appendFileSync(s.session, count(77));
  await wait(3500);
  chmodSync(s.dataDir, 0o700);
  // Shown again without reading again, so anything read while off would appear.
  s.stop();
  await s.choose(ready());
  assert.deepEqual(await s.chatgpt(), []);
});

test("Codex is read again once it is back on", async (t) => {
  const s = await start(t, ready({ codex: false }));
  appendFileSync(s.session, count(12));
  await s.choose(ready());
  assert.equal((await s.chatgpt()).length, 1);
});

test("terminal collectors come and go with their switch and their harness", async (t) => {
  const on = (harnesses = {}): State => ({ status: "ready", values: { ...ready(harnesses).values, terminals: { "claude-code": true, pi: true } } });
  const s = await start(t, ready());
  const files = [".claude/skills/paseo-quota/register.js", ".pi/agent/extensions/paseo-quota.js"].map((file) => path.join(s.home, file));
  const there = () => files.map((file) => existsSync(file));
  assert.deepEqual(there(), [false, false]);
  await s.choose(on());
  assert.deepEqual(there(), [true, true]);
  await s.choose(on({ pi: false }));
  assert.deepEqual(there(), [true, false]);
  await s.choose({ status: "invalid" });
  assert.deepEqual(there(), [true, false], "unknown choices change nothing");
  await s.choose(ready());
  assert.deepEqual(there(), [false, false]);
});

test("a new reading over 80% notifies in the app's language, unless alerts are off", async (t) => {
  const s = await start(t, { ...ready(), values: { ...ready().values, alerts: { ...ready().values.alerts, percent: { ...ready().values.alerts.percent, on: false } } } });
  await s.call("language.set", { locale: "zh-CN" });
  appendFileSync(s.session, count(81));
  await wait(3500);
  assert.deepEqual(s.sent, []);
  await s.choose(ready());
  assert.deepEqual(s.sent.map((input) => (input as { title: string }).title), ["ChatGPT · 每周额度已用 81%"], "said as soon as they are on");
});

test("a reset notifies although nothing else has changed", async (t) => {
  const { alerts } = ready().values;
  const on = { status: "ready" as const, values: { ...ready().values, alerts: { ...alerts, reset: { ...alerts.reset, on: true } } } };
  const s = await start(t, on);
  appendFileSync(s.session, count(20, 6));
  await wait(3500);
  await s.choose(on);
  assert.deepEqual(s.sent, []);
  await wait(3000);
  // Stands for the look every 30 seconds.
  await s.choose(on);
  await s.choose({ status: "invalid" });
  assert.deepEqual(s.sent.map((input) => (input as { title: string }).title), ["ChatGPT · Weekly: limit reset"]);
});

test("a reset while Paseo was closed is said after the restart", async (t) => {
  const { alerts } = ready().values;
  const on = { status: "ready" as const, values: { ...ready().values, alerts: { ...alerts, reset: { ...alerts.reset, on: true } } } };
  const before = await start(t, on);
  appendFileSync(before.session, count(20, 5));
  await wait(3500);
  before.stop();
  await wait(2000);
  const after = await start(t, on, before.home);
  await wait(300);
  assert.deepEqual(after.sent.map((input) => (input as { title: string }).title), ["ChatGPT · Weekly: limit reset"]);
});

test("sessions of an extra account are collected, but only where Paseo can wrap them", async (t) => {
  const s = await start(t, ready());
  const work = { extends: "claude", instanceSettings: { configDir: { mode: "managed" } } };
  const key = { extends: "claude", instanceSettings: { credentialSource: "api_key" } };
  const glm = { extends: "claude", env: { ANTHROPIC_BASE_URL: "https://example.invalid" } };
  writeFileSync(path.join(s.home, "config.json"), JSON.stringify({ agents: { providers: { work, key, glm, mine: { extends: "acp" } } } }));
  const can = (provider: string) => [{ provider, launchWrap: true }];
  assert.equal(await s.open("work", [{ provider: "work" }]), undefined, "a wrap would stop it from opening");
  assert.equal(await s.open("work", new Error("offline")), undefined);
  const opened = await s.open("work", can("work"));
  assert.ok(opened?.wrap);
  assert.equal(opened.provider, "work", "the session stays on its own account");
  const sharedKey = { claude: { env: { ANTHROPIC_API_KEY: "k" } }, plain: { extends: "claude" }, work };
  writeFileSync(path.join(s.home, "config.json"), JSON.stringify({ agents: { providers: { ...sharedKey, key, glm } } }));
  assert.equal(await s.open("plain", can("plain")), undefined, "it inherits the key");
  assert.equal(await s.open("claude"), undefined);
  assert.ok((await s.open("work", can("work")))?.wrap, "its own folder keeps the key out");
  for (const id of ["key", "glm", "mine", "gone"]) assert.equal(await s.open(id, can(id)), undefined, id);
});

test("a Codex account added while Paseo runs is read from its own folder", async (t) => {
  const s = await start(t, ready());
  const sessions = path.join(s.home, "providers", "codex-work", "sessions");
  mkdirSync(sessions, { recursive: true });
  const now = new Date().toISOString();
  const meta = { timestamp: now, type: "session_meta", payload: { id: "b", timestamp: now, model_provider: "openai", creator_account_id: "b" } };
  writeFileSync(path.join(sessions, "rollout-b.jsonl"), `${JSON.stringify(meta)}\n${count(33)}`);
  assert.equal((await s.chatgpt()).length, 0);
  const work = { extends: "codex", instanceSettings: { codexHome: { mode: "managed" } } };
  writeFileSync(path.join(s.home, "config.json"), JSON.stringify({ agents: { providers: { "codex-work": work } } }));
  await s.open("codex-work");
  await wait(300);
  assert.equal((await s.chatgpt()).length, 1);
  // The same choice on Paseo's own provider.
  renameSync(path.join(s.home, "providers", "codex-work"), path.join(s.home, "providers", "codex"));
  await s.choose(ready({ codex: false }));
  writeFileSync(path.join(s.home, "config.json"), JSON.stringify({ agents: { providers: { codex: { instanceSettings: work.instanceSettings } } } }));
  await s.choose(ready());
  await s.open("codex");
  await wait(300);
  assert.equal((await s.chatgpt()).length, 1);
});

test("a Claude command with the flag from an earlier version stays as it is", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "server-"));
  const config = path.join(home, "config.json");
  const text = '{"agents": {"providers":\n  {"claude": {"command": ["claude", "--setting-sources=user,project,local"]}}}}';
  writeFileSync(config, text);
  const s = await start(t, ready(), home);
  assert.ok((await s.open("claude"))?.wrap);
  await s.choose(ready({ pi: false }));
  assert.equal(readFileSync(config, "utf8"), text);
});
