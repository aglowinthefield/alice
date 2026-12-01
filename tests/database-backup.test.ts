import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { backupDatabase } from "../server/backup.js";
import { Board } from "../server/board.js";
import { migrate, migrations } from "../server/migrate.js";

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const titles = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return (db.prepare("SELECT title FROM cards ORDER BY title").all() as { title: string }[]).map(row => row.title); } finally { db.close(); }
};
/** A board with two cards, one of them with an attempt, closed so the file holds everything. */
function seed(path: string, repo: string) {
  const board = new Board(path);
  board.addRepo(repo);
  const first = board.createCard({ title: "Ship the login page", body: "With tests", repo });
  const second = board.createCard({ title: "Fix the flaky test", body: "", repo });
  board.setStatus(first.id, "ready");
  const run = board.claim(first.id);
  board.close();
  return { cardId: first.id, runId: run.id, idleId: second.id };
}
async function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [command, ...args], { env: { ...process.env, ...env, NO_COLOR: "1" } });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "exit") as [number];
  return { code, stdout: stdout.trim(), stderr };
}

test("a failed migration leaves the database file as it was and names a backup with the same board", t => {
  const dir = scratch(t), path = join(dir, "topiary.sqlite");
  seed(path, dir);
  const before = readFileSync(path);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const added = { name: "20990101T0000-added", up: (db: DatabaseSync) => db.exec("ALTER TABLE cards ADD COLUMN added TEXT; UPDATE cards SET title = 'changed'") };
  const broken = { name: "20990102T0000-broken", up: (db: DatabaseSync) => db.exec("SELECT * FROM missing") };
  let message = "";
  assert.throws(() => migrate(db, [...migrations, added, broken]), (error: Error) => { message = error.message; return true; });
  const backup = /the copy taken before migrating is (.+)$/.exec(message)?.[1];
  assert.match(message, /^Migration 20990102T0000-broken failed: no such table: missing\. No migration was applied/);
  assert.ok(backup && existsSync(backup), message);
  assert.match(backup, new RegExp(`backups[\\\\/]topiary-${5 + migrations.length}-\\d{8}T\\d{9}Z\\.sqlite$`), "named by schema version and UTC time");
  assert.ok(readFileSync(path).equals(before), "the database file is byte for byte unchanged");
  assert.deepEqual(titles(path), ["Fix the flaky test", "Ship the login page"]);
  assert.deepEqual(titles(backup), ["Fix the flaky test", "Ship the login page"]);
});

test("backups keep the newest five and leave other files alone", t => {
  const dir = scratch(t), path = join(dir, "topiary.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE cards (title TEXT)");
  db.close();
  backupDatabase(path, new Date("2026-01-01T00:00:00Z"));
  writeFileSync(join(dir, "backups", "keep-me.sqlite"), "");
  const made = [2, 3, 4, 5, 6, 7].map(day => backupDatabase(path, new Date(`2026-01-0${day}T00:00:00Z`)));
  // Two in the same millisecond get distinct names.
  const twin = backupDatabase(path, new Date("2026-01-07T00:00:00Z"));
  assert.equal(twin, made[5].replace(/\.sqlite$/, "-1.sqlite"));
  assert.deepEqual(readdirSync(join(dir, "backups")).sort(), ["keep-me.sqlite", ...[...made.slice(-4), twin].map(file => file.split(/[\\/]/).pop())].sort());
});

test("the server refuses to start after a failed migration and names the backup", async t => {
  const dir = scratch(t), path = join(dir, "topiary.sqlite");
  // A view where the baseline expects the cards table makes the real baseline migration fail. Topiary databases are WAL.
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE keep (note TEXT); INSERT INTO keep VALUES ('precious'); CREATE VIEW cards AS SELECT 1 AS id");
  db.close();
  const before = readFileSync(path);
  const server = fileURLToPath(new URL("../server/index.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", server], { cwd: process.cwd(), env: { ...process.env, HOME: dir, TOPIARY_DATA_DIR: dir, TOPIARY_PORT: "0" } });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "exit") as [number];
  assert.notEqual(code, 0);
  assert.match(stderr, /Migration 00000000T0000-baseline failed: .+ No migration was applied; the copy taken before migrating is .+backups[\\/]topiary-0-\d{8}T\d{9}Z\.sqlite/);
  assert.ok(readFileSync(path).equals(before), "the database file is byte for byte unchanged");
  assert.equal(existsSync(join(dir, "server.lock")), false, "the lock is released");
});

test("backup and restore-backup round-trip a board with cards and attempts", async t => {
  const dir = scratch(t), path = join(dir, "topiary.sqlite"), env = { TOPIARY_DATA_DIR: dir };
  const { cardId, runId, idleId } = seed(path, dir);
  const saved = await run(cli, ["backup"], env);
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /backups[\\/]topiary-\d+-\d{8}T\d{9}Z\.sqlite$/);

  // Change the board after the backup: rename the card and add another.
  const changed = new Board(path);
  changed.updateCard(idleId, { title: "Renamed", body: "", repo: dir });
  changed.createCard({ title: "Made after the backup", body: "", repo: dir });
  changed.close();

  // A live server owns the data directory, so restore refuses.
  writeFileSync(join(dir, "server.lock"), `${process.pid}\n`);
  const refused = await run(cli, ["restore-backup", saved.stdout], env);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /already owns this data directory .+ Stop the server before restoring a backup\./);
  rmSync(join(dir, "server.lock"));

  const restored = await run(cli, ["restore-backup", saved.stdout], env);
  assert.equal(restored.code, 0, restored.stderr);
  const replaced = /The database it replaced is saved as (.+?\.sqlite)\./.exec(restored.stdout)?.[1];
  assert.ok(replaced && existsSync(replaced), restored.stdout);
  assert.deepEqual(titles(replaced), ["Made after the backup", "Renamed", "Ship the login page"], "the replaced database is kept");
  assert.equal(existsSync(join(dir, "server.lock")), false, "restore releases the lock");

  const board = new Board(path);
  t.after(() => board.close());
  assert.deepEqual(board.listCards(dir).map(card => card.title).sort(), ["Fix the flaky test", "Ship the login page"]);
  assert.equal(board.getCard(cardId)?.attempts, 1);
  assert.deepEqual(board.listRuns(cardId).map(item => ({ id: item.id, attempt: item.attempt })), [{ id: runId, attempt: 1 }]);
  assert.equal(board.listBoards().length, 1);

  const junk = join(dir, "junk.sqlite");
  writeFileSync(junk, "not a database");
  const rejected = await run(cli, ["restore-backup", junk], env);
  assert.match(rejected.stderr, /junk\.sqlite is not a readable database/);
});
