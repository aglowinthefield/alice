import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Board } from "../server/board.js";
import { migrate, migrations } from "../server/migrate.js";
import { refusedStart } from "./server.js";

const version = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
/** user_version once every migration this code knows has run: five legacy backfills, then one per migration. */
const known = 5 + migrations.length;

test("a database a newer release upgraded is refused before any migration runs, naming both versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-newer-"));
  try {
    const path = join(dir, "topiary.sqlite"), db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${known + 2}`);
    assert.throws(() => migrate(db), new RegExp(`schema version ${known + 2}, but this Topiary only knows up to version ${known}\\b`));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master").get(), undefined, "nothing was created");
    assert.equal(version(db), known + 2, "user_version is left as the newer release wrote it");
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a database at exactly the version this code knows still opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-newer-"));
  try {
    const path = join(dir, "topiary.sqlite");
    new Board(path).close();
    const reopened = new Board(path);
    assert.equal(version(reopened.sqlite), known);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the server exits non-zero on a database a newer release upgraded, naming both versions, and frees its lock", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-newer-")), dataDir = join(home, "data");
  try {
    mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(join(dataDir, "topiary.sqlite"));
    db.exec(`PRAGMA user_version = ${known + 1}`);
    db.close();
    const refusal = await refusedStart({ HOME: home, TOPIARY_DATA_DIR: dataDir });
    assert.match(refusal, /exited with [1-9]/);
    assert.match(refusal, new RegExp(`schema version ${known + 1}, but this Topiary only knows up to version ${known}\\b`));
    const after = new DatabaseSync(join(dataDir, "topiary.sqlite"));
    assert.equal(version(after), known + 1, "the refused start did not touch the database");
    after.close();
    assert.equal(existsSync(join(dataDir, "server.lock")), false, "the next start isn't blocked by a stale lock");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
