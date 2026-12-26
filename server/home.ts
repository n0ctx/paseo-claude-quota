import { homedir } from "node:os";

/** Tools on Windows use the profile folder. `HOME` there comes from Git or a shell, and can point elsewhere. */
export const homeDir = (env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string =>
  (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
