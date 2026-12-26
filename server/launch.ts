import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PluginLaunchWrap, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { Harness } from "../shared/quota.ts";
import { PI_EXTENSION_SOURCE } from "./pi-extension-source.ts";
import { RELAY_SOURCE } from "./relay-source.ts";

/**
 * Writes a collector under a name derived from its content, so an update never changes a file that
 * a starting session is about to run.
 */
function ensureFile(dataDir: string, name: string, source: string): string {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const file = path.join(dataDir, `${name}-${hash}.mjs`);
  if (!holds(file, source)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, source, { mode: 0o600 });
    renameSync(temporary, file);
  }
  return file;
}

/** A damaged collector would end every session at once, so existence is not enough. */
function holds(file: string, source: string): boolean {
  try {
    return readFileSync(file, "utf8") === source;
  } catch {
    return false;
  }
}

// The files can go while Paseo keeps the wrap: an upgrade removes a versioned Node, or the user
// removes the plugin's data. A session then starts without its collector.
/**
 * In the desktop app `execPath` is Paseo's Electron helper, which needs the variable to act as Node.
 * Paseo removes it from session environments, so this puts it back for the relay alone.
 */
const WITH_RELAY =
  'if [ -x "$0" ] && [ -f "$1" ]; then exec /usr/bin/env ELECTRON_RUN_AS_NODE=1 "$0" "$@"; fi; shift 2; exec "$@"';
const WITH_EXTENSION = 'if [ -f "$0" ]; then exec "$@" --extension "$0"; fi; exec "$@"';

const WRAPS: Record<string, { harness: Harness; wrap(dataDir: string): PluginLaunchWrap }> = {
  claude: {
    harness: "claude-code",
    wrap: (dataDir) => ["/bin/sh", "-c", WITH_RELAY, process.execPath, ensureFile(dataDir, "relay", RELAY_SOURCE), dataDir],
  },
  pi: {
    harness: "pi",
    wrap: (dataDir) => ["/bin/sh", "-c", WITH_EXTENSION, ensureFile(dataDir, "pi-extension", PI_EXTENSION_SOURCE)],
  },
};

/** How to start a session so its quota is collected, or undefined to leave it untouched. */
export function collectorWrap(
  request: Pick<PluginSessionOpenRequest, "provider" | "purpose" | "wrap">,
  dataDir: string,
  harnesses: Record<Harness, boolean>,
  platform: NodeJS.Platform = process.platform,
): PluginLaunchWrap | undefined {
  const collector = Object.hasOwn(WRAPS, request.provider) ? WRAPS[request.provider] : undefined;
  // Paseo refuses to open a session whose hooks return two different wraps.
  if (!collector || request.wrap || request.purpose !== "interactive") return;
  if (platform === "win32" || !harnesses[collector.harness]) return;
  try {
    return collector.wrap(dataDir);
  } catch (error) {
    // A missing launcher would stop the session from starting. Lose the reading instead.
    console.error("Could not prepare the quota collector; this session is not collected", error);
    return;
  }
}
