import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CollectorHealth } from "../server/health.ts";
import { homeDir } from "../server/home.ts";
import { collectorLaunch, piCollector } from "../server/launch.ts";
import { accountFolder } from "../server/providers.ts";
import { codexHomes } from "../server/snapshot.ts";
import { applyTerminal, type TerminalHarness } from "../server/terminals.ts";

const temp = () => mkdtempSync(path.join(tmpdir(), "collect-"));
const ALL = { "claude-code": true, codex: true, pi: true };

/** A host whose replies bring numbers or not, as the test says. */
function host() {
  let newest = 0;
  const names = { claude: "claude-code", codex: "codex", pi: "pi" } as const;
  const health = new CollectorHealth(async () => newest, 0);
  return {
    health,
    reply: async (provider: keyof typeof names, brings: boolean, agentId = "a") => {
      health.turnStarted(agentId, 1000);
      newest = brings ? 2000 : 0;
      await health.turnFinished(names[provider], agentId);
      return health.of(names[provider]);
    },
  };
}

test("collecting is judged by what replies bring", async () => {
  const { health, reply } = host();
  let changes = 0;
  health.onChange(() => changes++);
  assert.equal(health.of("claude-code"), "waiting");
  health.opened("claude-code", "a", true);
  assert.equal(await reply("claude", true), "working");
  assert.equal(await reply("claude", false), "working", "one reply can be a local command");
  assert.equal(await reply("claude", false), "silent");
  assert.equal(await reply("claude", true), "working");
  assert.equal(changes, 3);
});

test("a session from before collecting started is to be reopened, unless it brings numbers", async () => {
  const { health, reply } = host();
  assert.equal(await reply("claude", true), "working", "it can still have its collector from before a restart");
  assert.equal(await reply("claude", false), "working", "one reply can be a local command");
  assert.equal(await reply("claude", false), "reopen");
  health.opened("claude-code", "a", true);
  assert.equal(await reply("claude", true), "working");
  assert.equal(await reply("codex", false), "waiting", "Codex needs no collector in its sessions");
  assert.equal(await reply("codex", false), "silent");
  health.set("pi", "unsupported");
  assert.equal(await reply("pi", false), "unsupported");
});

test("a complaint ends with its session, and a failure is not covered up", async () => {
  const { health, reply } = host();
  const state = () => health.of("claude-code");
  health.opened("claude-code", "a", false);
  assert.equal(await reply("claude", false), "reopen", "known to have no collector");
  health.closed("b");
  assert.equal(state(), "reopen");
  health.closed("a");
  assert.equal(state(), "waiting");
  health.set("claude-code", "failed");
  health.opened("claude-code", "a", false);
  assert.equal(await reply("claude", false), "failed");
  health.opened("claude-code", "c", true);
  assert.equal(state(), "waiting", "preparing one works again");
  health.opened("claude-code", "a", false);
  await reply("claude", false);
  health.off("claude-code");
  assert.equal(state(), "waiting");
});

const FILES = {
  "claude-code": [".claude-plugin/plugin.json", "hooks/hooks.json", "register.js"],
  pi: ["paseo-quota.js"],
};
const folder = (home: string, harness: TerminalHarness) =>
  path.join(home, harness === "pi" ? ".pi/agent/extensions" : ".claude/skills/paseo-quota");
const listed = (directory: string) =>
  existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(directory, path.join(e.parentPath, e.name))).sort() : null;

for (const harness of ["claude-code", "pi"] as const) {
  test(`the ${harness} collector for terminals leaves nothing behind`, () => {
    const [home, data] = [temp(), path.join(temp(), "a b")];
    const apply = (on: boolean) => applyTerminal(harness, on, { HOME: home }, data, () => piCollector(data));
    assert.equal(apply(false), undefined);
    assert.equal(listed(folder(home, harness)), null);
    assert.equal(apply(true), "on");
    assert.equal(apply(true), "on");
    assert.deepEqual(listed(folder(home, harness)), FILES[harness]);
    assert.ok(existsSync(path.join(data, "accounts")), "the collector writes nothing where the plugin has no folder");
    writeFileSync(path.join(folder(home, harness), "mine.txt"), "");
    assert.equal(apply(false), undefined);
    assert.deepEqual(listed(folder(home, harness)), ["mine.txt"]);
  });

  test(`a ${harness} file by someone else is left alone`, () => {
    const [home, data] = [temp(), temp()];
    const file = path.join(folder(home, harness), FILES[harness].at(-1)!);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "mine");
    for (const on of [true, false]) {
      assert.equal(applyTerminal(harness, on, { HOME: home }, data, () => piCollector(data)), on ? "foreign" : undefined);
      assert.equal(readFileSync(file, "utf8"), "mine");
    }
  });

  if (harness === "claude-code") {
    test("a folder of the user's own is not mixed with the mod, and a cut-off install is finished", () => {
      const [home, data] = [temp(), temp()];
      const apply = (on: boolean) => applyTerminal(harness, on, { HOME: home }, data, () => "");
      const hooks = path.join(folder(home, harness), "hooks/hooks.json");
      mkdirSync(path.dirname(hooks), { recursive: true });
      writeFileSync(hooks, "mine");
      assert.deepEqual([apply(true), apply(false)], ["foreign", undefined]);
      assert.equal(readFileSync(hooks, "utf8"), "mine");
      rmSync(hooks);
      apply(true);
      rmSync(path.join(folder(home, harness), "register.js"));
      assert.equal(apply(true), "on");
      apply(false);
      assert.equal(listed(folder(home, harness)), null);
    });
  }

  test(`a ${harness} folder that cannot be written is reported`, () => {
    const home = temp();
    writeFileSync(path.join(home, harness === "pi" ? ".pi" : ".claude"), "");
    assert.equal(applyTerminal(harness, true, { HOME: home }, temp(), () => "/gone"), "failed");
  });
}

test("the folders set for Claude Code and Pi are followed", () => {
  const [a, b, data] = [temp(), temp(), temp()];
  const env = { HOME: temp(), CLAUDE_CONFIG_DIR: a, PI_CODING_AGENT_DIR: b };
  for (const harness of ["claude-code", "pi"] as const) applyTerminal(harness, true, env, data, () => piCollector(data));
  assert.ok(existsSync(path.join(a, "skills/paseo-quota/register.js")));
  assert.ok(existsSync(path.join(b, "extensions/paseo-quota.js")));
});

test("Pi starts when the collector its extension points to is gone", async () => {
  const [home, data] = [temp(), temp()];
  const load = async (query: string) => {
    const file = path.join(folder(home, "pi"), "paseo-quota.js");
    // Pi reads `.js` as a module whatever a package.json says. Node needs the other extension.
    const copy = path.join(home, `${query}.mjs`);
    writeFileSync(copy, readFileSync(file));
    const events: string[] = [];
    await (await import(pathToFileURL(copy).href)).default({ on: (event: string) => events.push(event) });
    return events.length;
  };
  applyTerminal("pi", true, { HOME: home }, data, () => piCollector(data));
  assert.ok((await load("there")) > 0);
  applyTerminal("pi", true, { HOME: home }, data, () => path.join(data, "gone.mjs"));
  assert.equal(await load("gone"), 0);
});

test("on Windows a Claude session gets a mod instead of a wrapper", () => {
  const data = temp();
  const open = (provider: string, env = {}) => collectorLaunch({ provider, purpose: "interactive", env }, data, ALL, undefined, "win32");
  const directory = path.join(data, "claude-mod");
  delete process.env.CLAUDE_CODE_PLUGIN_DIRS;
  assert.deepEqual(open("claude", { A: "1" }), { env: { A: "1", CLAUDE_CODE_PLUGIN_DIRS: directory } });
  assert.deepEqual(open("claude", { CLAUDE_CODE_PLUGIN_DIRS: "C:\\x" })?.env, { CLAUDE_CODE_PLUGIN_DIRS: `C:\\x;${directory}` });
  assert.deepEqual(listed(directory), FILES["claude-code"]);
  assert.equal(open("pi"), undefined);
});

test("on Windows the profile folder is home, and case does not make a second one", () => {
  const env = { HOME: "/git", USERPROFILE: "/Users/X" };
  assert.deepEqual([homeDir(env, "win32"), homeDir(env, "linux")], ["/Users/X", "/git"]);
  const config = { agents: { providers: { codex: { env: { CODEX_HOME: "/users/x/.CODEX" } } } } };
  assert.deepEqual(codexHomes(config, env, "win32"), ["/users/x/.codex"]);
  assert.equal(codexHomes(config, env, "linux").length, 2);
});

test("finds the folder of an extra account as Paseo does", () => {
  const folder = (id: string, provider: object) => accountFolder(id, provider, "/p");
  const managed = { mode: "managed" };
  assert.equal(folder("work", { extends: "claude", instanceSettings: { configDir: managed } }), path.join("/p", "providers", "work"));
  assert.equal(folder("work", { extends: "codex", instanceSettings: { codexHome: { mode: "custom", path: "~/c" } } }), path.join(homedir(), "c"));
  assert.equal(folder("work", { extends: "codex", env: { CODEX_HOME: "/e" }, instanceSettings: { codexHome: managed } }), "/e");
  for (const instanceSettings of [undefined, {}, { codexHome: null }, { codexHome: "x" }, { codexHome: { mode: "custom" } }]) {
    assert.equal(folder("work", { extends: "codex", instanceSettings }), undefined);
  }
});
