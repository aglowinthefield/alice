import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where the board's data lives: `TOPIARY_DATA_DIR`, else `~/.local/share/topiary`. The server and `topiary doctor` share
 * it. A relative path is from the directory the command ran in, so `topiary serve` and `topiary backup` started there
 * find the same database.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.TOPIARY_DATA_DIR || join(homedir(), ".local", "share", "topiary"));
}
