import { homedir } from "node:os";
import { join } from "node:path";

/** Where the board's data lives: `TOPIARY_DATA_DIR`, else `~/.local/share/topiary`. The server and `topiary doctor` share it. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TOPIARY_DATA_DIR || join(homedir(), ".local", "share", "topiary");
}
