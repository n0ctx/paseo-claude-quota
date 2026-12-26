const FLAG = "--setting-sources";
const ADDED = `${FLAG}=user,project,local`;

/**
 * The Claude command that keeps Paseo's built-in source away from the local login. Paseo already
 * passes the flag with this value, and looks up a plain `claude` when no command is set.
 */
export function isolatedCommand(command: readonly string[] | undefined): [string, ...string[]] {
  const [program = "claude", ...args] = command ?? [];
  // Claude reads nothing after `--` as a flag, and neither does the built-in source.
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const flags = args.slice(0, end);
  if (flags.some((arg) => arg === FLAG || arg.startsWith(`${FLAG}=`))) return [program, ...args];
  return [program, ...flags, ADDED, ...args.slice(end)];
}

/** Undoes `isolatedCommand`, or returns null when the command does not have the flag as added. */
export function sharedCommand(command: readonly string[] | undefined): [string, ...string[]] | null {
  const [program = "claude", ...args] = command ?? [];
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const flags = args.slice(0, end);
  if (!flags.includes(ADDED)) return null;
  return [program, ...flags.filter((arg) => arg !== ADDED), ...args.slice(end)];
}

/** The commands to save so the built-in source can, or cannot, read the login of these providers. */
export function commandChanges(
  turnOn: boolean,
  ids: readonly string[],
  commandOf: (id: string) => string[] | undefined,
): Record<string, { command: string[] }> {
  const changes: Record<string, { command: string[] }> = {};
  for (const id of ids) {
    const own = commandOf(id);
    // A provider without its own command follows the main one. Writing one would cut that link.
    if (!turnOn && id !== "claude" && !own?.length && ids.includes("claude")) continue;
    const command = turnOn ? sharedCommand(own) : isolatedCommand(own ?? commandOf("claude"));
    if (command) changes[id] = { command };
  }
  return changes;
}
