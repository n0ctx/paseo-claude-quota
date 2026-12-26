import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RELAY_SOURCE } from "../server/relay-source.ts";
import { readReadings } from "../server/snapshot.ts";
import { combine } from "../shared/quota.ts";

const RELAY = path.join(import.meta.dirname, "../server/relay.mjs");
const RESET = Math.floor(Date.now() / 1000) + 7200;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function setup(account = { email: "a@example.invalid", org: "Org A", id: "a" }) {
  const root = mkdtempSync(path.join(tmpdir(), "relay-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  mkdirSync(home);
  signIn(home, account);
  return { root, home, data };
}
function signIn(home: string, { email, org, id }: { email: string; org: string; id: string }) {
  writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        accountUuid: `acct-${id}`,
        organizationUuid: `org-${id}`,
        emailAddress: email,
        organizationName: org,
      },
    }),
  );
}
const init = (email?: string, organization = "Org A") =>
  line({ type: "control_response", response: { response: { account: { email, organization, subscriptionType: "Claude Max" } } } });
const event = (unifiedWindows: unknown) => line({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows } });
const both = (five: number, seven: number) =>
  event({ five_hour: { utilization: five, resetsAt: RESET }, seven_day: { utilization: seven, resetsAt: RESET } });

function run(
  { root, home, data }: ReturnType<typeof setup>,
  output: string | Buffer,
  env: Record<string, string> = {},
) {
  const file = path.join(root, "out.txt");
  writeFileSync(file, output);
  return spawnSync(process.execPath, [RELAY, data, "/bin/cat", file], {
    cwd: existsSync(path.join(root, "work")) ? path.join(root, "work") : root,
    env: { PATH: "/usr/bin:/bin", HOME: home, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}
async function saved(s: ReturnType<typeof setup>) {
  const [current] = await readReadings(s.data, { readings: () => [] }, { HOME: s.home });
  // An account without a reading is listed too, with nothing in it.
  return current && (current.windows.length > 0 || current.formatChanged) ? combine("a", [current], Date.now()) : null;
}
const percentages = async (s: ReturnType<typeof setup>) =>
  (await saved(s))?.windows.map((window) => window.usedPct) ?? null;

test("the embedded relay matches relay.mjs", () => {
  assert.equal(RELAY_SOURCE, readFileSync(RELAY, "utf8"), "run `npm run build:collectors`");
});

test("a limit the account no longer has goes away once it resets", async () => {
  const s = setup();
  const soon = Math.floor(Date.now() / 1000) + 2;
  run(s, init("a@example.invalid") + event({ five_hour: { utilization: 0.8, resetsAt: soon }, seven_day: { utilization: 0.2, resetsAt: RESET } }));
  run(s, init("a@example.invalid") + event({ seven_day: { utilization: 0.3, resetsAt: RESET } }));
  assert.deepEqual(await percentages(s), [80, 30], "it still counts until then");
  await new Promise((resolve) => setTimeout(resolve, soon * 1000 - Date.now() + 50));
  assert.deepEqual(await percentages(s), [30]);
});

test("a limit that was unreadable is not taken as gone", async () => {
  const s = setup();
  const soon = Math.floor(Date.now() / 1000) + 2;
  run(s, init("a@example.invalid") + event({ five_hour: { utilization: 0.8, resetsAt: soon }, seven_day: { utilization: 0.2, resetsAt: RESET } }));
  run(s, init("a@example.invalid") + event({ five_hour: { utilization: "?", resetsAt: soon }, seven_day: { utilization: 0.3, resetsAt: RESET } }));
  await new Promise((resolve) => setTimeout(resolve, soon * 1000 - Date.now() + 50));
  assert.deepEqual(await percentages(s), [null, 30]);
});

test("remembers a period that ended before its time", async () => {
  const s = setup();
  const week = (utilization: number, resetsAt: number) => event({ seven_day: { utilization, resetsAt } });
  const later = RESET + 6 * 86_400;
  run(s, init("a@example.invalid") + week(0.67, RESET) + week(0.02, later) + week(0.03, later));
  assert.equal(Date.parse((await saved(s))!.windows[0]!.resetEarlyAt!), (later - 7 * 86_400) * 1000);
});

test("keeps limits it has not seen before", async () => {
  const s = setup();
  const limit = { utilization: 0.1, resetsAt: RESET };
  run(s, init("a@example.invalid") + event({ seven_day_fable: limit, five_hour: limit, seven_day: limit, status: "allowed", ["x/../y"]: limit, monthly: limit }));
  assert.deepEqual((await saved(s))?.windows.map((w) => [w.id, w.scope]), [["five_hour", null], ["seven_day", null], ["seven_day_fable", "Fable"], ["monthly", "Monthly"]]);
});

test("stops saving when Claude is turned off while a session runs", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.4, 0.1));
  writeFileSync(path.join(s.data, "off-claude-code"), "");
  run(s, init("a@example.invalid") + both(0.9, 0.9));
  assert.deepEqual(await percentages(s), [40, 10]);
});

test("saves both windows for the signed-in account", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.41, 0.17));
  const account = await saved(s);
  assert.deepEqual(account?.windows.map((w) => w.usedPct), [41, 17]);
  assert.equal(account?.plan, "Claude Max");
  assert.equal(account?.label, "a@example.invalid");
});

test("a limit that refuses a reply counts as used up", async () => {
  const s = setup();
  const refused = { utilization: 0.994, resetsAt: RESET, status: "rejected" };
  run(s, init("a@example.invalid") + event({ five_hour: refused, seven_day: { ...refused, status: "allowed_warning" } }));
  assert.deepEqual(await percentages(s), [100, 99.4]);
});

test("the newest reading wins even when it is lower, and an omitted window is kept", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.9, 0.5) + event({ five_hour: { utilization: 0.02, resetsAt: RESET } }));
  assert.deepEqual(await percentages(s), [2, 50]);
});

test("a reply without a new event confirms the last numbers", async () => {
  const s = setup();
  const result = (output_tokens: number, is_error = false) =>
    `${JSON.stringify({ type: "result", is_error, usage: { output_tokens } })}\\n`;
  const at = async (last: string) => {
    const script = `printf '${(init("a@example.invalid") + both(0.4, 0.1)).replaceAll("\n", "\\n")}'; sleep 0.3; printf '${last}'`;
    const before = Date.now();
    spawnSync(process.execPath, [RELAY, s.data, "/bin/sh", "-c", script], { env: { HOME: s.home, PATH: "/bin:/usr/bin" } });
    assert.deepEqual(await percentages(s), [40, 10]);
    return Date.parse((await saved(s))!.collectedAt!) - before;
  };
  const [event, reply, command, failure] = [await at(""), await at(result(5)), await at(result(0)), await at(result(5, true))];
  assert.ok(reply! > event! + 200, "a reply refreshes the time");
  assert.ok(command! < 300 && failure! < 300, "a local command or an error does not");
});

/** Runs a session that prints `first`, waits while `meanwhile` runs, then prints `second`. */
async function twoSteps(s: ReturnType<typeof setup>, first: string, meanwhile: () => void, second: string) {
  writeFileSync(path.join(s.root, "1"), first);
  writeFileSync(path.join(s.root, "2"), second);
  const script = `cat ${s.root}/1; sleep 0.6; cat ${s.root}/2`;
  const child = spawn(process.execPath, [RELAY, s.data, "/bin/sh", "-c", script], { env: { HOME: s.home, PATH: "/bin:/usr/bin" } });
  child.stdout.resume();
  await new Promise((resolve) => setTimeout(resolve, 350));
  meanwhile();
  await new Promise((resolve) => child.on("close", resolve));
}
const reply = line({ type: "result", is_error: false, usage: { output_tokens: 5 } });

test("a reply does not bring back numbers that another session has replaced", async () => {
  const s = setup();
  const start = init("a@example.invalid") + both(0.4, 0.1);
  await twoSteps(s, start, () => run(s, init("a@example.invalid") + both(0.6, 0.1)), reply);
  assert.deepEqual(await percentages(s), [60, 10]);
});

test("a reply never saves a reading that was rejected for another account", async () => {
  const s = setup();
  const A = { email: "a@example.invalid", org: "Org A", id: "a" };
  run(s, init(A.email) + both(0.4, 0.1));
  signIn(s.home, { email: "b@example.invalid", org: "Org B", id: "b" });
  await twoSteps(s, init(A.email) + both(0.9, 0.9), () => signIn(s.home, A), reply);
  assert.deepEqual(await percentages(s), [40, 10]);
});

test("replaces a damaged file", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.1, 0.1));
  const [name] = readdirSync(path.join(s.data, "accounts"));
  writeFileSync(path.join(s.data, "accounts", name!), "{oops");
  run(s, init("a@example.invalid") + both(0.2, 0.3));
  assert.deepEqual(await percentages(s), [20, 30]);
});

test("flags an unreadable event, keeps the last numbers, and clears the flag later", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.1, 0.2) + event(undefined));
  assert.equal((await saved(s))?.formatChanged, true);
  assert.deepEqual(await percentages(s), [10, 20]);
  run(s, init("a@example.invalid") + both(0.1, 0.2));
  assert.equal((await saved(s))?.formatChanged, false);
});

test("ignores event text quoted in chat", async () => {
  const s = setup();
  run(s, init("a@example.invalid") + line({ type: "assistant", text: both(0.9, 0.9), rate_limit_info: {} }));
  assert.equal(await saved(s), null);
});

for (const [name, output, env] of [
  ["another account", init("b@example.invalid") + both(0.4, 0.1), {}],
  ["the same email in another organization", init("a@example.invalid", "Org B") + both(0.4, 0.1), {}],
  ["a session without an email", init(undefined) + both(0.4, 0.1), {}],
  ["a session that never said who it is", both(0.4, 0.1), {}],
  ["an API key session", init("a@example.invalid") + both(0.4, 0.1), { ANTHROPIC_API_KEY: "x" }],
  ["another endpoint", init("a@example.invalid") + both(0.4, 0.1), { ANTHROPIC_BASE_URL: "https://example.invalid" }],
] as const) {
  test(`drops readings from ${name}`, async () => {
    const s = setup();
    run(s, output, env);
    assert.equal(await saved(s), null);
  });
}

for (const [name, file] of [
  ["user", "home/.claude/settings.json"],
  ["project", "work/.claude/settings.local.json"],
] as const) {
  test(`drops readings when ${name} settings route Claude elsewhere`, async () => {
    const s = setup();
    const settings = path.join(s.root, file);
    mkdirSync(path.dirname(settings), { recursive: true });
    mkdirSync(path.join(s.root, "work"), { recursive: true });
    writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } }));
    run(s, init("a@example.invalid") + both(0.4, 0.1));
    assert.equal(await saved(s), null);
  });
}

test("an event about a window that already reset changes nothing", async () => {
  const s = setup();
  const past = { utilization: 0.9, resetsAt: RESET - 90_000 };
  run(s, init("a@example.invalid") + both(0.1, 0.2) + event({ five_hour: past, seven_day: past }));
  assert.deepEqual(await percentages(s), [10, 20]);
  assert.equal((await saved(s))?.formatChanged, false);
});

test("stops saving when the login changes while a session runs", async () => {
  const s = setup();
  const script = path.join(s.root, "session.sh");
  writeFileSync(path.join(s.root, "1"), init("a@example.invalid") + both(0.4, 0.1));
  writeFileSync(path.join(s.root, "2"), both(0.9, 0.9));
  writeFileSync(script, `cat ${s.root}/1; sleep 1; cat ${s.root}/2`);
  const child = spawn(process.execPath, [RELAY, s.data, "/bin/sh", script], { env: { HOME: s.home, PATH: "/bin:/usr/bin" } });
  child.stdout.resume();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await percentages(s), [40, 10]);
  signIn(s.home, { email: "b@example.invalid", org: "Org B", id: "b" });
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(await saved(s), null, "account B must not get this session's reading");
  assert.equal(readdirSync(path.join(s.data, "accounts")).length, 1);
});

test("passes output through byte for byte", () => {
  const s = setup();
  const parts = [init("a@example.invalid"), both(0.1, 0.1)];
  for (let i = 0; i < 20_000; i++) parts.push(line({ i, text: "中文é😀".repeat(i % 40) }));
  const output = Buffer.from(`${parts.join("")}${"x".repeat(9 * 1024 * 1024)}\n${both(0.2, 0.2)}no newline`);
  const result = run(s, output);
  assert.ok(result.stdout.equals(output));
  assert.equal(result.stderr.length, 0);
});

test("collects after a line too long to inspect", async () => {
  const s = setup();
  run(s, `${init("a@example.invalid")}${"x".repeat(9 * 1024 * 1024)}\n${both(0.3, 0.2)}`);
  assert.deepEqual(await percentages(s), [30, 20]);
});

test("keeps the session working when nothing can be saved", () => {
  const s = setup();
  mkdirSync(s.data);
  chmodSync(s.data, 0o500);
  const output = init("a@example.invalid") + both(0.1, 0.1) + "after\n";
  const result = run(s, output);
  assert.equal(result.stdout.toString(), output);
  assert.equal(result.status, 0);
});

test("saves files only the user can read", () => {
  const s = setup();
  run(s, init("a@example.invalid") + both(0.1, 0.1));
  const listing = spawnSync("/bin/ls", ["-lR", s.data]).stdout.toString();
  assert.match(listing, /-rw-------/);
  assert.doesNotMatch(listing, /\.tmp/);
});

test("keeps stdin, exit code and environment intact", () => {
  const s = setup();
  const result = spawnSync(
    process.execPath,
    [RELAY, s.data, "/bin/sh", "-c", 'cat; echo "[$ELECTRON_RUN_AS_NODE]"; echo err >&2; exit 7'],
    { input: "hello\n", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
  );
  assert.equal(result.stdout.toString(), "hello\n[]\n");
  assert.equal(result.stderr.toString(), "err\n");
  assert.equal(result.status, 7);
});

test("reports a command that cannot start", () => {
  const s = setup();
  const result = spawnSync(process.execPath, [RELAY, s.data, "/nonexistent"]);
  assert.equal(result.status, 127);
  assert.match(result.stderr.toString(), /Could not start/);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`forwards ${signal} and leaves no process behind`, async () => {
    const s = setup();
    const child = spawn(process.execPath, [RELAY, s.data, "/bin/sh", "-c", "echo $$; exec sleep 30"]);
    const pid = Number(await new Promise((resolve) => child.stdout.once("data", (d) => resolve(String(d)))));
    child.kill(signal);
    const ended = await new Promise((resolve) => child.on("close", (_code, by) => resolve(by)));
    assert.equal(ended, signal);
    assert.throws(() => process.kill(pid, 0));
  });
}

const NODE = process.execPath;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Runs a Node script behind the relay. The script's first line of output must be its process ID. */
async function start(script: string) {
  const child = spawn(NODE, [RELAY, setup().data, NODE, "-e", `console.log(process.pid);${script}`]);
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const pid = Number(String(await new Promise((resolve) => child.stdout.once("data", resolve))).split("\n")[0]);
  return { child, pid, ended };
}

for (const [name, onTerm] of [["flushes on SIGTERM", "process.stdout.write('x',()=>process.exit(0))"], ["ignores SIGTERM", ""]]) {
  test(`stops a Claude that ${name} when Paseo stops reading`, async () => {
    const { child, pid, ended } = await start(
      `process.on("SIGTERM",()=>{${onTerm}});setInterval(()=>process.stdout.write("y".repeat(3e5)),5)`,
    );
    child.stdout.pause();
    await sleep(300);
    child.stdout.destroy();
    await ended;
    assert.equal(alive(pid), false);
  });
}

test("ends with Claude even if a process it started keeps the pipe open", async () => {
  const { ended } = await start(
    `require("child_process").spawn("/bin/sleep",["8"],{stdio:["ignore","inherit","ignore"],detached:true}).unref();setTimeout(()=>process.exit(3),50)`,
  );
  const startedAt = Date.now();
  assert.deepEqual(await ended, { code: 3, signal: null });
  assert.ok(Date.now() - startedAt < 3000);
});

test("kills a Claude that ignores SIGTERM", async () => {
  const { child, pid, ended } = await start(`process.on("SIGTERM",()=>{});setInterval(()=>{},1e3)`);
  child.kill("SIGTERM");
  assert.equal((await ended).signal, "SIGKILL");
  assert.equal(alive(pid), false);
});

test("delivers all output before ending by signal", async () => {
  const child = spawn(NODE, [RELAY, setup().data, "/bin/sh", "-c", "head -c 140000 /dev/zero; kill -KILL $$"]);
  await sleep(500);
  let bytes = 0;
  child.stdout.on("data", (chunk) => (bytes += chunk.length));
  const signal = await new Promise((resolve) => child.on("close", (_code, by) => resolve(by)));
  assert.deepEqual([bytes, signal], [140_000, "SIGKILL"]);
});

test("never reports a death by signal as success", () => {
  for (const signal of ["PIPE", "USR1", "XFSZ"]) {
    const result = spawnSync(NODE, [RELAY, setup().data, "/bin/sh", "-c", `kill -${signal} $$`]);
    assert.ok(result.signal !== null || (result.status ?? 0) > 128, signal);
  }
});

test("keeps the variable for a command that is the Electron helper itself", () => {
  const result = spawnSync(NODE, [RELAY, setup().data, NODE, "-p", "process.env.ELECTRON_RUN_AS_NODE"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  assert.equal(result.stdout.toString(), "1\n");
});
