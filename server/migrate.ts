import { readdirSync } from "node:fs";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { nodeTooOld } from "./platform.js";

/**
 * A schema change: one file in server/migrations named `<UTC yyyymmddThhmm>-<what>.ts` whose default export changes
 * the database synchronously. They run in filename order. A timestamp rather than a sequence number means two
 * branches that each add one never pick the same name, and each runs once, recorded by name in the `migrations`
 * table the baseline creates, so one merged after a later-named one still runs. A migration imports only node: modules
 * and copies any app value it needs, so a later change to the app never changes what it writes (and never forms an
 * import cycle with board.ts, which waits on the top-level await below). A migration must not use conflict clauses
 * that end the transaction (OR ROLLBACK), because writes after an implicit rollback would commit outside it.
 */
export type Migration = { name: string; up: (db: DatabaseSync) => void };

/** The schema as it stood before migrations. Its reserved timestamp sorts before any real one. */
export const baselineName = "00000000T0000-baseline";
/**
 * PRAGMA user_version 1 to 5 marked the one-off backfills in the baseline. After them, user_version is 5 plus the
 * number of migrations applied, so it only grows and tools that read it see each one land.
 */
const legacyVersions = 5;

/** The migration files to load, in the order they run. Throws on a misnamed file or one that would sort before the baseline. */
export function migrationOrder(files: string[]): string[] {
  const sorted = files.filter(file => file.endsWith(".ts")).sort();
  for (const file of sorted) if (!/^\d{8}T\d{4}-[a-z0-9-]+\.ts$/.test(file)) throw new Error(`server/migrations/${file} must be named <UTC yyyymmddThhmm>-<what>.ts`);
  if (sorted[0] !== `${baselineName}.ts` || sorted.slice(1).some(file => file.startsWith(baselineName.split("-")[0])))
    throw new Error(`server/migrations/${baselineName}.ts must run first; name new migrations by the current UTC time`);
  return sorted;
}

const dir = join(import.meta.dirname, "migrations");
export const migrations: Migration[] = await Promise.all(migrationOrder(readdirSync(dir)).map(async file =>
  ({ name: file.slice(0, -3), up: (await import(pathToFileURL(join(dir, file)).href)).default })));

/**
 * Runs each migration the database hasn't recorded, each in its own transaction. A failure rolls that one back and stops.
 * Refuses a database whose user_version is above what this code knows, since a newer release changed its schema.
 */
export function migrate(db: DatabaseSync, list: Migration[] = migrations): void {
  // The runner's transaction guard is setAuthorizer, so on older Node every start would fail inside the first migration.
  const tooOld = nodeTooOld(process.versions.node);
  if (tooOld) throw new Error(tooOld);
  // An await or a yield would let the transaction commit before the rest of the body ran, so only plain functions run.
  for (const { name, up } of list) if (typeof up !== "function" || Object.getPrototypeOf(up) !== Function.prototype)
    throw new Error(`Migration ${name} must export a plain synchronous function, not an async function or a generator`);
  const path = db.location();
  if (!path) throw new Error("Migrations need a database file");
  // Running on a schema this code has never seen could misread or overwrite what a newer release wrote.
  const found = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, known = legacyVersions + list.length;
  if (found > known) throw new Error(`The database at ${path} is at schema version ${found}, but this Topiary only knows up to version ${known}. A newer Topiary has upgraded it, so update Topiary rather than run this older release against it.`);
  const applied = (conn: DatabaseSync) => new Set(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migrations'").get()
    ? (conn.prepare("SELECT name FROM migrations").all() as { name: string }[]).map(row => row.name) : []);
  for (const { name, up } of list.filter(migration => !applied(db).has(migration.name))) {
    // Each migration gets its own connection, closed when it returns, so a connection, statement or promise it kept
    // can't write afterwards. While it runs, only the runner may end the transaction.
    const conn = new DatabaseSync(path);
    try {
      conn.exec("BEGIN IMMEDIATE");
      // Another process may have run it while this one waited for the write lock.
      if (!applied(conn).has(name)) {
        conn.setAuthorizer(action => action === constants.SQLITE_TRANSACTION ? constants.SQLITE_DENY : constants.SQLITE_OK);
        const result: unknown = up(conn);
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") throw new Error("it returned a promise; migrations must be synchronous");
        conn.setAuthorizer(null);
        if (!conn.isTransaction) throw new Error("it ended the transaction itself");
        conn.prepare("INSERT INTO migrations (name, appliedAt) VALUES (?, ?)").run(name, new Date().toISOString());
        conn.exec(`PRAGMA user_version = ${legacyVersions + applied(conn).size}`);
      }
      conn.exec("COMMIT");
    } catch (error) {
      // A statement such as INSERT OR ROLLBACK may already have ended the transaction, and the migration may have closed the connection.
      if (conn.isOpen) { conn.setAuthorizer(null); if (conn.isTransaction) conn.exec("ROLLBACK"); }
      throw new Error(`Migration ${name} failed: ${(error as Error).message}`, { cause: error });
    } finally { if (conn.isOpen) conn.close(); }
  }
}
