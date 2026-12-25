import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PluginLaunchWrap, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { RELAY_SOURCE } from "./relay-source.ts";

/**
 * Writes the relay under a name derived from its content, so an update never changes a file that a
 * starting session is about to run.
 */
export function ensureRelay(dataDir: string): string {
  const hash = createHash("sha256").update(RELAY_SOURCE).digest("hex").slice(0, 12);
  const file = path.join(dataDir, `relay-${hash}.mjs`);
  if (!holdsRelay(file)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, RELAY_SOURCE, { mode: 0o600 });
    renameSync(temporary, file);
  }
  return file;
}

/** A damaged relay would end every session at once, so existence is not enough. */
function holdsRelay(file: string): boolean {
  try {
    return readFileSync(file, "utf8") === RELAY_SOURCE;
  } catch {
    return false;
  }
}

/** The relay launch for a session, or undefined when the session should start untouched. */
export function relayWrap(
  request: Pick<PluginSessionOpenRequest, "provider" | "purpose" | "wrap">,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): PluginLaunchWrap | undefined {
  // Paseo refuses to open a session whose hooks return two different wraps.
  if (request.wrap || request.provider !== "claude" || request.purpose !== "interactive") return;
  if (platform === "win32") return;
  try {
    // In the desktop app `execPath` is Paseo's Electron helper, which needs the variable to act as
    // Node. Paseo removes it from session environments, so `env` puts it back for the relay alone.
    return ["/usr/bin/env", "ELECTRON_RUN_AS_NODE=1", process.execPath, ensureRelay(dataDir), dataDir];
  } catch (error) {
    // A missing launcher would stop Claude from starting. Lose the reading instead.
    console.error("Could not prepare the quota relay; this session is not collected", error);
    return;
  }
}
