import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";

// A repository with no remote is a normal first board. Its settings dialog asks for local merges, which used to run
// `git fetch origin` and show the raw "'origin' does not appear to be a git repository" error to every new user.
test("local merges: a repository without an origin remote has nothing to list and no error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-local-only-"));
  try {
    const repo = join(dir, "repo"), data = join(dir, "data");
    mkdirSync(repo); mkdirSync(data);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "local only\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    const board = new Board(join(dir, "board.sqlite"));
    board.addRepo(repo);
    assert.deepEqual(await new Integration(board, data).localMerges(repo), { cards: [], main: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
