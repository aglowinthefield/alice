import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Board } from "../server/board.js";
import { migrate, migrations } from "../server/migrate.js";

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
    const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      cwd: process.cwd(),
      // Port 0: if the check ever stopped refusing, the server would bind somewhere harmless instead of a fixed port.
      env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: dataDir, TOPIARY_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let output = "";
    child.stdout?.on("data", chunk => { output += chunk.toString(); });
    child.stderr?.on("data", chunk => { output += chunk.toString(); });
    // A server that started instead of refusing says so over IPC and would never exit, so stop it and fail at once.
    let listening = false;
    child.on("message", message => { if ((message as { type?: string }).type === "listening") { listening = true; child.kill("SIGKILL"); } });
    const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
    const outcome = listening ? "listening" : code;
    assert.notEqual(outcome, "listening", `the server started on a newer database: ${output}`);
    assert.notEqual(outcome, 0, output);
    assert.match(output, new RegExp(`schema version ${known + 1}, but this Topiary only knows up to version ${known}\\b`));
    const after = new DatabaseSync(join(dataDir, "topiary.sqlite"));
    assert.equal(version(after), known + 1, "the refused start did not touch the database");
    after.close();
    assert.equal(existsSync(join(dataDir, "server.lock")), false, "the next start isn't blocked by a stale lock");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
