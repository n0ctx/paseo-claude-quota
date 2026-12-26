import { mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CLAUDE_MOD_SOURCE } from "./claude-mod-source.ts";
import { homeDir } from "./home.ts";

/** Marks the files below as this plugin's, so that it never replaces or removes any other. */
const MARK = "// Installed by the Quota plugin for Paseo (claude-quota).\n";

export type TerminalHarness = "claude-code" | "pi";
/** "foreign": a file with the same name is there that this plugin did not write. */
export type TerminalState = "on" | "failed" | "foreign";
type Env = Record<string, string | undefined>;

const MANIFEST = {
  name: "paseo-quota",
  version: "1.0.0",
  description: "Saves the quota percentages Claude Code already has, for the Quota plugin in Paseo.",
};

/** A Claude Code plugin with one module. The marked file comes last: it is what makes the rest count. */
const claudeMod = (dataDir: string): [string, string][] => [
  [path.join(".claude-plugin", "plugin.json"), `${JSON.stringify(MANIFEST, null, 2)}\n`],
  [path.join("hooks", "hooks.json"), `${JSON.stringify({ modules: ["../register.js"] }, null, 2)}\n`],
  ["register.js", MARK + CLAUDE_MOD_SOURCE.replace('"__DATA_DIR__"', () => JSON.stringify(dataDir))],
];

/** Pi does not start when an extension is broken, so this one survives a missing collector. */
const piExtension = (collector: string) => `${MARK}export default async function (pi) {
  try {
    (await import(${JSON.stringify(pathToFileURL(collector).href)})).default(pi);
  } catch {
    // The plugin was removed.
  }
}
`;

/** Collectors save only where this folder is, so that they stop once the plugin's data is removed. */
const allowSaving = (dataDir: string) => mkdirSync(path.join(dataDir, "accounts"), { recursive: true, mode: 0o700 });

/** Where Claude Code looks for the mod in sessions that Paseo opens on Windows. */
export function writeClaudeMod(dataDir: string): string {
  const directory = path.join(dataDir, "claude-mod");
  allowSaving(dataDir);
  writeAll(directory, claudeMod(dataDir));
  return directory;
}

/** Adds or removes the collector for sessions outside Paseo. */
export function applyTerminal(harness: TerminalHarness, on: boolean, env: Env, dataDir: string, piCollector: () => string): TerminalState | undefined {
  const claude = harness === "claude-code";
  const directory = claude
    ? path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir(env), ".claude"), "skills", "paseo-quota")
    : path.join(env.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir(env), ".pi", "agent"), "extensions");
  try {
    const files = claude ? claudeMod(dataDir) : [["paseo-quota.js", on ? piExtension(piCollector()) : ""] as [string, string]];
    const owner = ownerOf(directory, files);
    if (owner === "other") return on ? "foreign" : undefined;
    if (on) {
      allowSaving(dataDir);
      writeAll(directory, files);
      return "on";
    }
    if (owner === "nobody") return;
    for (const [name] of files) rmSync(path.join(directory, name), { force: true });
    if (!claude) return;
    // Fails on a folder that holds anything else, which is then not this plugin's to remove.
    for (const name of ["hooks", ".claude-plugin", ""]) rmdirSync(path.join(directory, name));
    return;
  } catch (error) {
    console.error("Could not change the collector for terminal sessions", (error as NodeJS.ErrnoException).code);
    return on ? "failed" : undefined;
  }
}

/** Without the marked file, what is there counts as ours only if it is what a cut-off install leaves. */
function ownerOf(directory: string, files: [string, string][]): "us" | "other" | "nobody" {
  const present = files.map(([name, text]) => ({ text, saved: read(path.join(directory, name)) })).filter(({ saved }) => saved !== null);
  if (present.length === 0) return "nobody";
  const last = files.at(-1)!;
  if (read(path.join(directory, last[0]))?.startsWith(MARK)) return "us";
  return present.every(({ text, saved }) => saved === text) ? "us" : "other";
}

function read(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Replaces each file at once, because a session can start at any moment. */
function writeAll(directory: string, files: [string, string][]): void {
  for (const [name, text] of files) {
    const file = path.join(directory, name);
    if (read(file) === text) continue;
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
}
