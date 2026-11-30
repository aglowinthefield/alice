import { closeSync, existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { acquireLock } from "./lock.ts";

// Copies of the board database live in `<data dir>/backups`. Only the newest few are kept, so an upgrade a day never
// fills the disk. Imported by the server (before each migration) and by the CLI, so it uses only node: modules and lock.ts.
const keep = 5;
const backupName = /^topiary-\d+-(\d{8}T\d{9}Z(?:-\d+)?)\.sqlite$/;

/**
 * Copies the database at `path` to `backups/topiary-<schema version>-<UTC time>.sqlite` beside it, deletes all but the
 * newest five backups, and returns the copy's path. The schema version is PRAGMA user_version, which says which
 * Topiary can read the copy. VACUUM INTO reads one consistent snapshot, so the server may keep writing meanwhile.
 */
export function backupDatabase(path: string, at = new Date()): string {
  if (!existsSync(path)) throw new Error(`There is no database at ${path}`);
  const dir = join(dirname(path), "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  let file: string;
  try {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    const stamp = at.toISOString().replace(/[-:.]/g, "");
    file = join(dir, `topiary-${version}-${stamp}.sqlite`);
    for (let n = 1; existsSync(file); n++) file = join(dir, `topiary-${version}-${stamp}-${n}.sqlite`);
    db.prepare("VACUUM INTO ?").run(file);
  } finally { db.close(); }
  const stale = readdirSync(dir).flatMap(name => { const stamp = backupName.exec(name)?.[1]; return stamp ? [{ name, stamp }] : []; })
    .sort((a, b) => a.stamp < b.stamp ? 1 : -1).slice(keep);
  // A backup another process holds open can't be deleted on Windows; the next backup tries again.
  for (const { name } of stale) try { rmSync(join(dir, name)); } catch { /* still open elsewhere */ }
  return file;
}

/**
 * Replaces the database at `path` with the backup `file` and returns where the database it replaced was saved, or null
 * when there was none. It holds the server lock beside the database throughout, so it refuses while the server runs.
 */
export async function restoreDatabase(file: string, path: string): Promise<string | null> {
  if (!existsSync(file)) throw new Error(`There is no backup at ${file}`);
  const lockPath = join(dirname(path), "server.lock");
  let lock: number;
  try { lock = acquireLock(lockPath); }
  catch (error) { throw new Error(`${(error as Error).message} Stop the server before restoring a backup.`, { cause: error }); }
  try {
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      let check: string;
      try { check = (source.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check; }
      catch (error) { throw new Error(`${file} is not a readable database: ${(error as Error).message}`, { cause: error }); }
      if (check !== "ok") throw new Error(`${file} is damaged: ${check}`);
      if (!source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cards'").get()) throw new Error(`${file} is not a Topiary database: it has no cards table`);
      const saved = existsSync(path) ? backupDatabase(path) : null;
      // SQLite's backup API writes through the destination's own journal, so a WAL file left beside it can't replay old pages over the copy.
      await backup(source, path);
      return saved;
    } finally { source.close(); }
  } finally { closeSync(lock); unlinkSync(lockPath); }
}
