import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Each `ALICE_*` setting from before the rename fills its `TOPIARY_*` name when that is unset, so code reads only
 * `TOPIARY_*` and a service still on Alice's env file keeps its settings. It runs when this module loads: entry points
 * import it before anything that reads the environment.
 */
export function adoptLegacyEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(env))
    if (name.startsWith("ALICE_") && value !== undefined) env[`TOPIARY_${name.slice("ALICE_".length)}`] ??= value;
}
adoptLegacyEnv();

/**
 * Where the board's data lives: `TOPIARY_DATA_DIR`, else an existing `~/.local/share/alice` from before the rename,
 * which stays put because its database stores absolute worktree paths, else `~/.local/share/topiary`. The server and
 * `topiary doctor` share it.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TOPIARY_DATA_DIR) return env.TOPIARY_DATA_DIR;
  const legacy = join(homedir(), ".local", "share", "alice");
  return existsSync(legacy) ? legacy : join(homedir(), ".local", "share", "topiary");
}

/** The board's database in `dir`: `topiary.sqlite`, or `alice.sqlite` when only that one exists there. */
export function databaseFile(dir: string): string {
  const legacy = join(dir, "alice.sqlite"), current = join(dir, "topiary.sqlite");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
