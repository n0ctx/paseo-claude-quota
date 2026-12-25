const FLAG = "--setting-sources";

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
  return [program, ...flags, `${FLAG}=user,project,local`, ...args.slice(end)];
}
