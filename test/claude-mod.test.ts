import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CLAUDE_MOD_SOURCE } from "../server/claude-mod-source.ts";
import { readSavedReadings } from "../server/store.ts";

const SOURCE = readFileSync(path.join(import.meta.dirname, "../server/claude-mod.mjs"), "utf8");
const place = (dataDir: string) => SOURCE.replace('"__DATA_DIR__"', () => JSON.stringify(dataDir));
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const RESET = inHours(2);

type Limit = { kind: string; percentUsed: unknown; resetsAt?: string };
const limits = (five: number, seven = 17): Limit[] => [
  { kind: "five_hour", percentUsed: five, resetsAt: RESET },
  { kind: "seven_day", percentUsed: seven, resetsAt: RESET },
];
const keyOf = (id: string) => createHash("sha256").update(`acct-${id}:org-${id}`).digest("hex");

/** A session with the mod loaded, and a `$` that does what Claude Code's would do on disk. */
async function session({ rateLimits = [] as Limit[], env = {} as Record<string, string>, root = "" } = {}) {
  root ||= mkdtempSync(path.join(tmpdir(), "mod-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data dir $&");
  const accounts = path.join(data, "accounts");
  mkdirSync(home, { recursive: true });
  mkdirSync(accounts, { recursive: true });
  const signIn = (id: string) =>
    writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: `acct-${id}`, organizationUuid: `org-${id}`, emailAddress: `${id}@example.invalid` } }),
    );
  if (!existsSync(path.join(home, ".claude.json"))) signIn("a");

  const module = path.join(root, `register-${Math.random()}.mjs`);
  writeFileSync(module, place(data));
  const { register } = await import(pathToFileURL(module).href);
  const hooks = new Map<string, Function>();
  register((event: string, hook: Function) => hooks.set(event, hook));

  const current = { rateLimits };
  const variables: Record<string, string> = { HOME: home, ...env };
  const $ = {
    session: { usage: async () => ({ rateLimits: current.rateLimits }) },
    env: { get: async (name: string) => variables[name] },
    fs: {
      read: (file: string) => readFile(file, "utf8"),
      exists: async (file: string) => existsSync(file),
      write: async (file: string, text: string) => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text);
      },
      rename,
      remove: (file: string) => rm(file),
    },
  };
  const fire = async (event: string, input: object) => {
    const answer = {};
    assert.equal(await hooks.get(event)!($, input, async () => answer), answer, "the event passes through unchanged");
  };
  await fire("session.start", {});

  const file = (id = "a") => path.join(accounts, `${keyOf(id)}.terminal.json`);
  return {
    root,
    data,
    accounts,
    signIn,
    current,
    variables,
    file,
    fire,
    measure(next: Limit[], changed = ["rateLimits"]) {
      current.rateLimits = next;
      return fire("session.measure", { rateLimits: next, changed });
    },
    reply: (extra: object = {}) => fire("turn.complete", { reason: "answer", usage: { output_tokens: 2 }, ...extra }),
    saved: (id = "a") => (existsSync(file(id)) ? JSON.parse(readFileSync(file(id), "utf8")) : null),
    used: (id = "a") => {
      if (!existsSync(file(id))) return null;
      const { windows } = JSON.parse(readFileSync(file(id), "utf8"));
      return [windows.five_hour?.usedPct, windows.seven_day?.usedPct];
    },
  };
}

test("the embedded mod matches claude-mod.mjs", () => {
  assert.equal(CLAUDE_MOD_SOURCE, SOURCE, "run `npm run build:collectors`");
});

test("saves what the store can read, and leaves no temporary file", async () => {
  const s = await session();
  await s.measure([...limits(41), { kind: "spend_limit", percentUsed: 62, resetsAt: RESET }]);
  assert.deepEqual(readdirSync(s.accounts), [`${keyOf("a")}.terminal.json`]);
  const saved = s.saved();
  assert.equal(saved.label, "a@example.invalid");
  assert.deepEqual(Object.keys(saved.windows), ["five_hour", "seven_day"]);
  assert.deepEqual([saved.plan, saved.completeAt, saved.limitReached, saved.unrecognizedAt], [null, null, null, null]);
  const [reading] = await readSavedReadings(s.data);
  assert.deepEqual(reading?.windows.map((window) => window.usedPct), [41, 17]);
});

test("only a reply renews numbers that did not move", async () => {
  const s = await session();
  await s.measure(limits(41));
  const first = s.saved().windows.five_hour.observedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await s.measure(limits(41), ["cost", "context"]);
  await s.reply({ reason: "error" });
  await s.reply({ reason: "aborted" });
  await s.reply({ usage: { output_tokens: 0 } });
  await s.reply({ agentId: "sub" });
  assert.equal(s.saved().windows.five_hour.observedAt, first);
  await s.reply();
  assert.notEqual(s.saved().windows.five_hour.observedAt, first);
});

test("saves nothing once the login changes, even if it changes back", async () => {
  const s = await session();
  await s.measure(limits(41));
  s.signIn("b");
  await s.measure(limits(77));
  await s.reply();
  assert.deepEqual([s.used("a"), s.used("b")], [[41, 17], null]);
  s.signIn("a");
  await s.reply();
  assert.deepEqual(s.used("a"), [41, 17]);
});

test("waits for a reply when loaded in mid-session", async () => {
  const s = await session({ rateLimits: limits(41) });
  await s.measure(limits(41, 18));
  await s.reply({ reason: "error" });
  assert.equal(s.saved(), null, "these can be from the login before");
  await s.reply();
  assert.deepEqual(s.used(), [41, 18]);
});

test("saves nothing when it should not", async () => {
  const off = await session();
  writeFileSync(path.join(off.data, "off-claude-code"), "");
  await off.measure(limits(41));
  await off.reply();
  assert.equal(off.saved(), null);

  const gone = await session();
  rmSync(gone.data, { recursive: true });
  await gone.measure(limits(41));
  await gone.reply();
  assert.equal(existsSync(gone.data), false, "must not come back");

  for (const env of [
    { ANTHROPIC_API_KEY: "x" },
    { ANTHROPIC_AUTH_TOKEN: "x" },
    { CLAUDE_CODE_OAUTH_TOKEN: "x" },
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { ANTHROPIC_BASE_URL: "http://localhost:1" },
  ] as Record<string, string>[]) {
    const s = await session({ env });
    await s.measure(limits(41));
    await s.reply();
    assert.equal(s.saved(), null, Object.keys(env)[0]);
  }

  const unsigned = await session({ env: { HOME: "/nowhere" } });
  await unsigned.measure(limits(41));
  await unsigned.reply();
  assert.equal(unsigned.saved(), null);
});

test("follows CLAUDE_CONFIG_DIR, and on Windows alone USERPROFILE over HOME", async () => {
  for (const [name, OS] of [["CLAUDE_CONFIG_DIR", ""], ["USERPROFILE", "Windows_NT"], ["USERPROFILE", ""]] as const) {
    const other = await session();
    other.signIn("b");
    const s = await session({ env: { [name]: path.join(other.root, "home"), OS } });
    await s.measure(limits(41));
    const theirs = name !== "USERPROFILE" || OS !== "";
    assert.deepEqual([s.used("a"), s.used("b")], theirs ? [null, [41, 17]] : [[41, 17], null], name);
  }
});

test("remembers a period that ended before its time", async () => {
  const s = await session();
  await s.measure(limits(67));
  await s.measure([{ kind: "five_hour", percentUsed: 2, resetsAt: inHours(5) }]);
  const { windows } = s.saved();
  assert.deepEqual(windows.five_hour.replaced, { usedPct: 67, resetsAt: RESET });
  assert.equal(windows.seven_day.usedPct, 17, "one that is left out stays");
});

test("marks limits it cannot read, and keeps the last good ones", async () => {
  const s = await session();
  await s.measure(limits(41));
  await s.measure([{ kind: "five_hour", percentUsed: "?", resetsAt: RESET }]);
  assert.notEqual(s.saved().unrecognizedAt, null);
  assert.deepEqual(s.used(), [41, 17]);
  await s.measure(limits(42));
  assert.equal(s.saved().unrecognizedAt, null);
});

test("a failure never reaches the session", async () => {
  const s = await session();
  s.current.rateLimits = null as never;
  await s.reply();
  s.variables.HOME = "/nowhere";
  await s.measure(limits(41));
});

test("takes a Windows path as it is", () => {
  const dir = "C:\\Users\\Jo $1\\.paseo\\plugin-data\\claude-quota";
  const line = place(dir).split("\n").find((text) => text.startsWith("const DATA_DIR"))!;
  assert.equal(new Function(`${line} return DATA_DIR;`)(), dir);
});

test("asks Claude Code for nothing but files, variables and the limits", () => {
  assert.equal(SOURCE.split('"__DATA_DIR__"').length, 2);
  assert.doesNotMatch(SOURCE, /^import |\bimport\(/m);
  const calls = [...new Set(SOURCE.match(/\$\.[a-z]+\.[a-zA-Z]+/g))].sort();
  assert.deepEqual(calls, ["$.env.get", "$.fs.exists", "$.fs.read", "$.fs.remove", "$.fs.rename", "$.fs.write", "$.session.usage"]);
});
