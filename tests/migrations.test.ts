import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Board } from "../server/board.js";
import { baselineName, migrate, migrationOrder, migrations, type Migration } from "../server/migrate.js";
import { preMigrationDatabase } from "./pre-migration.js";

const version = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const names = (db: DatabaseSync) => (db.prepare("SELECT name FROM migrations ORDER BY name").all() as { name: string }[]).map(row => row.name);
const notes = (db: DatabaseSync) => (db.prepare("SELECT body FROM notes").all() as { body: string }[]).map(row => row.body);
/** A database file removed when the test ends. Migrations run on their own connection, so they need a file, not :memory:. */
function scratch(t: TestContext): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "topiary-migrations-")), db = new DatabaseSync(join(dir, "test.sqlite"));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}
const ledger = (body = "") => ({ name: "20990101T0000-first", up: (db: DatabaseSync) => db.exec(`CREATE TABLE migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL); CREATE TABLE notes (body TEXT); ${body}`) });

/** Every table, index and trigger with its columns, so two databases compare equal when their schemas match, whatever order columns were added in. */
function schema(db: DatabaseSync) {
  const objects = db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type, name").all() as { type: string; name: string; tbl_name: string }[];
  return objects.map(({ type, name, tbl_name }) => ({ type, name, tbl_name,
    columns: type === "table" ? db.prepare(`SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo('${name}') ORDER BY name`).all().map(column => ({ ...column })) : [] }));
}

test("a database made by the first release upgrades to the current schema and keeps its cards, runs and boards", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-migrations-"));
  try {
    // The whole schema of the first commit (0b55665), with one board, a failed card and its run.
    const path = join(dir, "old.sqlite"), old = new DatabaseSync(path);
    old.exec(`CREATE TABLE cards (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), attempt INTEGER NOT NULL, status TEXT NOT NULL, pid INTEGER, worktree TEXT, sessionId TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', error TEXT, startedAt TEXT, finishedAt TEXT, UNIQUE(cardId, attempt));
      CREATE TABLE boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0);
      INSERT INTO boards VALUES ('b1', '/repos/old', 0);
      INSERT INTO cards VALUES ('c1', 'Old card', 'Body from the first release', '/repos/old', 'failed', 'manual', '2026-10-24T22:00:00.000Z', '2026-10-24T22:30:00.000Z');
      INSERT INTO runs VALUES ('r1', 'c1', 1, 'failed', 4242, '/worktrees/c1', 'session-1', 'Starting Pi.\nTurn 1: bash ×1\nAll done.', 'Pi exited (1)', '2026-10-24T22:01:00.000Z', '2026-10-24T22:30:00.000Z');`);
    old.close();

    const upgraded = new Board(path);
    const card = upgraded.getCard("c1");
    assert.deepEqual({ title: card?.title, body: card?.body, repo: card?.repo, status: card?.status, source: card?.source, createdAt: card?.createdAt, updatedAt: card?.updatedAt, attempts: card?.attempts },
      { title: "Old card", body: "Body from the first release", repo: "/repos/old", status: "failed", source: "manual", createdAt: "2026-10-24T22:00:00.000Z", updatedAt: "2026-10-24T22:30:00.000Z", attempts: 1 });
    const run = upgraded.sqlite.prepare("SELECT id, attempt, status, pid, worktree, sessionId, output, error, startedAt, finishedAt, turns, turnsIncomplete, report FROM runs").get();
    assert.deepEqual({ ...run }, { id: "r1", attempt: 1, status: "failed", pid: 4242, worktree: "/worktrees/c1", sessionId: "session-1", output: "Starting Pi.\nTurn 1: bash ×1\nAll done.", error: "Pi exited (1)", startedAt: "2026-10-24T22:01:00.000Z", finishedAt: "2026-10-24T22:30:00.000Z", turns: 1, turnsIncomplete: 1, report: "All done." });
    assert.deepEqual(upgraded.listBoards().map(board => ({ id: board.id, repo: board.repo })), [{ id: "b1", repo: "/repos/old" }]);

    const fresh = new Board(join(dir, "fresh.sqlite")), current = schema(fresh.sqlite);
    assert.deepEqual(schema(upgraded.sqlite), current);
    const recorded = () => (upgraded.sqlite.prepare("SELECT name FROM migrations ORDER BY name").all() as { name: string }[]).map(row => row.name);
    assert.deepEqual(recorded(), migrations.map(migration => migration.name));
    assert.equal(version(upgraded.sqlite), 5 + migrations.length, "user_version counts each migration after the five legacy backfills");
    fresh.close();
    upgraded.close();

    const reopened = new Board(path);
    assert.deepEqual(schema(reopened.sqlite), current, "a second start changes nothing");
    assert.equal(reopened.getCard("c1")?.title, "Old card");
    assert.equal(version(reopened.sqlite), 5 + migrations.length, "reopening does not advance user_version");
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run started on a database whose turnsIncomplete column defaults to 1 still counts every turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-migrations-"));
  try {
    // Databases from before turn counts gained the column with DEFAULT 1, which used to mark every later run as an estimate.
    const board = new Board(join(dir, "board.sqlite")), db = board.sqlite;
    const runsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name='runs'").get() as { sql: string }).sql;
    db.exec(`DROP TABLE runs; ${runsSql.replace("turnsIncomplete INTEGER NOT NULL DEFAULT 0", "turnsIncomplete INTEGER NOT NULL DEFAULT 1")}`);
    const card = board.createCard({ title: "Count turns", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    assert.equal((db.prepare("SELECT turnsIncomplete FROM runs WHERE id=?").get(run.id) as { turnsIncomplete: number }).turnsIncomplete, 0);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a database from the last release before migrations upgrades to the same schema as a fresh one", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-migrations-"));
  try {
    preMigrationDatabase(join(dir, "old.sqlite")).close();
    const upgraded = new Board(join(dir, "old.sqlite")), fresh = new Board(join(dir, "fresh.sqlite"));
    assert.deepEqual(schema(upgraded.sqlite), schema(fresh.sqlite));
    assert.equal(version(upgraded.sqlite), version(fresh.sqlite));
    upgraded.close(); fresh.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pending migrations run once in one transaction, and a failing one rolls them all back, stops and says which it was", t => {
  const db = scratch(t);
  const first = ledger("INSERT INTO notes VALUES ('first')");
  const broken = { name: "20990102T0000-second", up: (db: DatabaseSync) => db.exec("CREATE TABLE half (id INTEGER); INSERT INTO notes VALUES ('second'); SELECT * FROM missing") };
  const fixed = { ...broken, up: (db: DatabaseSync) => db.exec("CREATE TABLE half (id INTEGER); INSERT INTO notes VALUES ('second')") };
  const later = { name: "20990103T0000-third", up: (db: DatabaseSync) => db.exec("INSERT INTO notes VALUES ('third')") };
  // A new database has nothing to back up, so the message names no copy.
  assert.throws(() => migrate(db, [first, broken, later]), /^Error: Migration 20990102T0000-second failed: no such table: missing$/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master").get(), undefined, "the migration before the failed one is rolled back too");
  assert.equal(version(db), 0, "rolled-back migrations do not advance user_version");
  migrate(db, [first]);
  assert.throws(() => migrate(db, [first, broken, later]), /Migration 20990102T0000-second failed: no such table: missing\. No migration was applied; the copy taken before migrating is .+\.sqlite$/);
  assert.deepEqual(notes(db), ["first"], "nothing after the failure ran");
  assert.equal(version(db), 6);
  migrate(db, [first, fixed, later]);
  assert.equal(version(db), 8);
  migrate(db, [first, fixed, later]);
  assert.equal(version(db), 8, "running again with nothing pending leaves user_version alone");
  assert.deepEqual(notes(db), ["first", "second", "third"]);
  assert.deepEqual(names(db), [first.name, fixed.name, later.name]);
});

test("a migration merged after a later-named one still runs", t => {
  const db = scratch(t);
  const first = ledger();
  const late = { name: "20990103T0000-late", up: (db: DatabaseSync) => db.exec("INSERT INTO notes VALUES ('late')") };
  const early = { name: "20990102T0000-early", up: (db: DatabaseSync) => db.exec("INSERT INTO notes VALUES ('early')") };
  migrate(db, [first, late]);
  migrate(db, [first, early, late]);
  assert.deepEqual(notes(db), ["late", "early"]);
});

test("a migration that ends the transaction itself keeps its own error and name", t => {
  const db = scratch(t);
  // INSERT OR ROLLBACK ends the transaction when its constraint fails, so the runner must not roll back a second time.
  const clash = { name: "20990102T0000-clash", up: (db: DatabaseSync) => db.exec("INSERT INTO notes VALUES ('kept'); CREATE TABLE ids (id INTEGER PRIMARY KEY); INSERT INTO ids VALUES (1); INSERT OR ROLLBACK INTO ids VALUES (1)") };
  migrate(db, [ledger()]);
  assert.throws(() => migrate(db, [ledger(), clash]), /^Error: Migration 20990102T0000-clash failed: UNIQUE constraint failed: ids\.id\. It ended the transaction itself, so writes after that may have been kept; the copy taken before migrating is /);
  assert.deepEqual(notes(db), [], "its writes rolled back");
  assert.deepEqual(names(db), [ledger().name]);
  assert.equal(version(db), 6);
});

test("a migration can't commit early, and nothing it kept can write after it returns", async t => {
  const db = scratch(t);
  migrate(db, [ledger()]);
  const committing = { name: "20990102T0000-commit", up: (db: DatabaseSync) => db.exec("INSERT INTO notes VALUES ('early'); COMMIT; INSERT INTO notes VALUES ('after')") };
  assert.throws(() => migrate(db, [ledger(), committing]), /^Error: Migration 20990102T0000-commit failed: not authorized\. No migration was applied/);
  let late: Promise<void> | undefined;
  const promised = { name: "20990102T0000-promised", up: (db: DatabaseSync) => {
    db.exec("INSERT INTO notes VALUES ('early')");
    return late = Promise.resolve().then(() => db.exec("INSERT INTO notes VALUES ('late')"));
  } };
  assert.throws(() => migrate(db, [ledger(), promised]), /Migration 20990102T0000-promised failed: it returned a promise/);
  await assert.rejects(late!, /database is not open/);
  let kept: StatementSync | undefined;
  const keeper = { name: "20990102T0000-keeper", up: (db: DatabaseSync) => { kept = db.prepare("INSERT INTO notes VALUES ('kept')"); } };
  migrate(db, [ledger(), keeper]);
  assert.throws(() => kept!.run(), /finalized/);
  assert.deepEqual(notes(db), [], "neither the early commit, the promise nor the kept statement wrote anything");
  assert.deepEqual(names(db), [ledger().name, keeper.name]);
  assert.equal(version(db), 7);
});

test("async functions and generators are refused before any migration runs", t => {
  const db = scratch(t);
  const bodies = [
    async (db: DatabaseSync) => { await Promise.resolve(); db.exec("INSERT INTO notes VALUES ('async')"); },
    function* (db: DatabaseSync) { yield; db.exec("INSERT INTO notes VALUES ('generator')"); },
    async function* (db: DatabaseSync) { yield; db.exec("INSERT INTO notes VALUES ('async generator')"); },
  ];
  for (const up of bodies)
    assert.throws(() => migrate(db, [ledger(), { name: "20990103T0000-later", up } as unknown as Migration]), /Migration 20990103T0000-later must export a plain synchronous function/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('notes', 'migrations')").get(), undefined, "not even the earlier migration ran");
  assert.equal(version(db), 0);
});

test("the baseline runs first and new migrations sort after it", t => {
  assert.equal(migrations[0].name, baselineName);
  assert.deepEqual(migrationOrder(["20261128T1530-add-priority.ts", `${baselineName}.ts`, "20261201T0900-add-label.ts"]), [`${baselineName}.ts`, "20261128T1530-add-priority.ts", "20261201T0900-add-label.ts"]);
  assert.throws(() => migrationOrder(["00000000T0000-alpha.ts", `${baselineName}.ts`]), /must run first/);
  assert.throws(() => migrationOrder(["20261128T1530-add-priority.ts"]), /must run first/);
  assert.throws(() => migrationOrder([`${baselineName}.ts`, "add-priority.ts"]), /must be named/);
  // The README's example name applies on a fresh database once the baseline has made the table it changes.
  const db = scratch(t);
  migrate(db, [...migrations, { name: "20261128T1530-add-priority", up: db => db.exec("ALTER TABLE cards ADD COLUMN readmeExample TEXT") }]);
  assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('cards') WHERE name='readmeExample'").get());
});

test("migrations import only node: modules, so a change to the app never changes what one writes", () => {
  const dir = join("server", "migrations");
  const imports = readdirSync(dir).flatMap(file => [...readFileSync(join(dir, file), "utf8").matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm)]
    .map(match => match[1] ?? match[2]).filter(spec => !spec.startsWith("node:")).map(spec => `${file} imports ${spec}`));
  assert.deepEqual(imports, [], "copy the value into the migration instead");
});

test("schema changes live only in server/migrations", () => {
  const files = readdirSync("server", { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts") && !file.startsWith("migrations"));
  const offenders = files.filter(file => /\b(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|TRIGGER)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|TRIGGER))\b/i.test(readFileSync(join("server", file), "utf8")));
  assert.deepEqual(offenders, [], "add a file to server/migrations instead");
});
