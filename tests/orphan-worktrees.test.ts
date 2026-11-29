import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync, ftruncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Board } from "../server/board.js";
import { diskUsage, orphanWorktrees, purgeOrphanWorktrees } from "../server/orphan-worktrees.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Topiary Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const branchExists = (repo: string, branch: string) => { try { git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); return true; } catch { return false; } };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-orphans-"));
  const data = join(dir, "data"), repo = join(dir, "repo"), gone = join(dir, "gone");
  for (const path of [repo, gone]) { execFileSync("git", ["init", "-q", "-b", "main", path]); git(path, "commit", "-q", "--allow-empty", "-m", "init"); }
  const board = new Board(join(dir, "board.sqlite"));
  const worktree = (cardId: string, base = repo) => { const path = join(data, "worktrees", cardId); git(base, "worktree", "add", "-q", "-b", `topiary/${cardId}`, path); return path; };
  const archived = (title: string) => { const card = board.createCard({ title, body: "", repo }); const path = worktree(card.id); board.setStatus(card.id, "done"); board.setArchived(repo, [card.id], true); return { id: card.id, path }; };
  return { dir, data, repo, gone, board, worktree, archived, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("orphaned worktrees are those of archived cards, removed boards and unknown cards, and purge removes them without losing a commit", async () => {
  const f = fixture(), { board, data, repo, gone } = f;
  try {
    board.addRepo(repo);
    const removedBoard = board.addRepo(gone);
    // Live: a Ready card and a Done card keep their worktrees.
    const live = board.createCard({ title: "Live", body: "", repo }), done = board.createCard({ title: "Done", body: "", repo });
    f.worktree(live.id); f.worktree(done.id); board.setStatus(done.id, "done");
    // Archived with only uncommitted changes: the worktree and its branch both go.
    const merged = f.archived("Merged");
    writeFileSync(join(merged.path, "scratch.txt"), "uncommitted");
    // Archived with a commit main lacks: the worktree goes, the branch stays.
    const unmerged = f.archived("Unmerged");
    git(unmerged.path, "commit", "-q", "--allow-empty", "-m", "card work");
    // Its commit is on its upstream, which `git branch -d` would accept, but not on main: the branch stays.
    const upstream = f.archived("Upstream");
    git(upstream.path, "commit", "-q", "--allow-empty", "-m", "upstream work");
    git(repo, "branch", "-q", "other", `topiary/${upstream.id}`);
    git(repo, "branch", "-q", `--set-upstream-to=other`, `topiary/${upstream.id}`);
    // Its commit is on the branch the main checkout has out, which `git branch -d` would accept, but not on main.
    const checkedOut = f.archived("Checked out");
    git(checkedOut.path, "commit", "-q", "--allow-empty", "-m", "feature work");
    git(repo, "checkout", "-q", "-b", "feature");
    git(repo, "merge", "-q", "--ff-only", `topiary/${checkedOut.id}`);
    // A commit made on a detached HEAD is on no ref, so its worktree stays.
    const detached = f.archived("Detached");
    git(detached.path, "checkout", "-q", "--detach");
    git(detached.path, "commit", "-q", "--allow-empty", "-m", "detached work");
    const detachedHead = git(detached.path, "rev-parse", "HEAD");
    // On a removed board whose repository was then deleted: Git can't reach it, so it goes as a plain folder.
    const stranded = board.createCard({ title: "Stranded", body: "", repo: gone });
    const strandedPath = f.worktree(stranded.id, gone);
    board.archiveBoard(removedBoard.id);
    rmSync(gone, { recursive: true, force: true });
    // A card-ID folder with no card, and stray entries a hook may leave, which are never touched.
    const unknown = randomUUID(), unknownPath = join(data, "worktrees", unknown);
    mkdirSync(unknownPath); writeFileSync(join(unknownPath, "file.txt"), "x".repeat(10_000));
    mkdirSync(join(data, "worktrees", "not-a-card")); symlinkSync(join(f.dir, "nowhere"), join(data, "worktrees", ".env"));

    const expected = new Map<string, string>([[merged.id, "archived"], [unmerged.id, "archived"], [upstream.id, "archived"], [checkedOut.id, "archived"], [detached.id, "archived"], [stranded.id, "board removed"], [unknown, "no card"]]);
    assert.deepEqual(new Map(orphanWorktrees(data, board).map(item => [item.cardId, item.reason])), new Map([...expected].sort(([a], [b]) => a.localeCompare(b))));
    assert.deepEqual(orphanWorktrees(join(f.dir, "empty"), board), [], "no worktrees folder means no orphans");

    const { removed, freedBytes } = await purgeOrphanWorktrees(data, board);
    const outcome = (item: { branch: string; kept?: string; error?: string }) => [item.branch, item.kept ? "kept" : item.error ?? "removed"];
    assert.deepEqual(new Map(removed.map(item => [item.cardId, outcome(item)])), new Map([
      [merged.id, ["deleted", "removed"]], [unmerged.id, ["kept", "removed"]], [upstream.id, ["kept", "removed"]], [checkedOut.id, ["kept", "removed"]],
      [detached.id, ["none", "kept"]], [stranded.id, ["none", "removed"]], [unknown, ["none", "removed"]],
    ]));
    assert.match(removed.find(item => item.cardId === detached.id)!.kept!, new RegExp(`checked-out commit ${detachedHead.slice(0, 12)} is on no branch or tag`));
    assert.equal(typeof freedBytes, "number");
    for (const id of [merged.id, unmerged.id, upstream.id, checkedOut.id]) assert.ok(!existsSync(join(data, "worktrees", id)), "archived worktrees are gone");
    assert.equal(git(detached.path, "rev-parse", "HEAD"), detachedHead, "the detached commit is still checked out");
    assert.ok(!existsSync(strandedPath) && !existsSync(unknownPath));
    assert.ok(existsSync(join(data, "worktrees", live.id)) && existsSync(join(data, "worktrees", done.id)), "live cards keep theirs");
    assert.ok(existsSync(join(data, "worktrees", "not-a-card")), "stray folders are left alone");
    assert.ok(!branchExists(repo, `topiary/${merged.id}`));
    for (const id of [unmerged.id, upstream.id, checkedOut.id, detached.id, live.id]) assert.ok(branchExists(repo, `topiary/${id}`), "a branch main lacks is kept");
    assert.doesNotMatch(git(repo, "worktree", "list", "--porcelain"), new RegExp(merged.id), "Git forgot the removed worktree");
    assert.match(board.listCardEvents(merged.id).at(-1)!.reason, /Worktree removed by topiary purge-worktrees, with branch topiary\//);
    assert.match(board.listCardEvents(unmerged.id).at(-1)!.reason, /branch topiary\/\S+ kept because main lacks its commits/);
    assert.doesNotMatch(board.listCardEvents(detached.id).at(-1)!.reason ?? "", /purge-worktrees/, "a kept worktree records no removal");
    assert.equal(board.getCard(merged.id)!.status, "archived", "purging changes no card's status");
    assert.deepEqual(orphanWorktrees(data, board).map(item => item.cardId), [detached.id], "only the kept worktree is still an orphan");
  } finally { f.close(); }
});

test("purge keeps what Git can't read or would lose: submodule commits, other repositories, broken config, corrupt refs", async () => {
  const f = fixture(), { board, data, repo, dir } = f;
  const gitFile = (cwd: string, ...args: string[]) => git(cwd, "-c", "protocol.file.allow=always", ...args);
  try {
    board.addRepo(repo);
    // A submodule with a commit made in the card worktree, which lives only in the worktree's own Git data.
    const sub = join(dir, "sub");
    execFileSync("git", ["init", "-q", "-b", "main", sub]); git(sub, "commit", "-q", "--allow-empty", "-m", "sub init");
    gitFile(repo, "submodule", "add", "-q", sub, "sub"); git(repo, "commit", "-q", "-m", "add submodule");
    const withSubmodule = f.archived("Submodule");
    gitFile(withSubmodule.path, "submodule", "update", "-q", "--init");
    git(join(withSubmodule.path, "sub"), "commit", "-q", "--allow-empty", "-m", "local-only submodule work");
    const subCommit = git(join(withSubmodule.path, "sub"), "rev-parse", "HEAD");
    // The branch is checked out in a second worktree, so it stays, but the orphan itself goes.
    const shared = f.archived("Shared branch");
    git(shared.path, "checkout", "-q", "--detach");
    const second = join(dir, "second");
    git(repo, "worktree", "add", "-q", second, `topiary/${shared.id}`);
    // A corrupt branch ref: Git can't say what is checked out, so nothing is taken for an empty branch.
    const corrupt = f.archived("Corrupt ref");
    writeFileSync(join(repo, ".git", "refs", "heads", "topiary", corrupt.id), "garbage\n");
    // A folder under a card ID that is a repository of its own, with a malformed config: the only copy of its commit.
    const standalone = randomUUID(), standalonePath = join(data, "worktrees", standalone);
    execFileSync("git", ["init", "-q", "-b", "main", standalonePath]); git(standalonePath, "commit", "-q", "--allow-empty", "-m", "only copy");
    writeFileSync(join(standalonePath, ".git", "config"), "[core\n bad", { flag: "a" });

    const first = new Map((await purgeOrphanWorktrees(data, board)).removed.map(item => [item.cardId, item]));
    assert.match(first.get(withSubmodule.id)!.kept!, /submodules/);
    assert.equal(git(join(withSubmodule.path, "sub"), "cat-file", "-t", subCommit), "commit", "the submodule commit survives");
    assert.match(first.get(corrupt.id)!.error!, /No such ref: HEAD|cannot read the commit/);
    assert.ok(existsSync(corrupt.path));
    assert.match(first.get(standalone)!.kept!, /repository of its own/);
    assert.ok(existsSync(join(standalonePath, ".git", "config")), "the other repository is untouched");
    const sharedResult = first.get(shared.id)!;
    assert.deepEqual([sharedResult.branch, sharedResult.error, sharedResult.kept], ["kept", undefined, undefined], "the worktree counts as removed");
    assert.equal(sharedResult.branchKept, `it is checked out in ${second}`);
    assert.ok(!existsSync(shared.path) && branchExists(repo, `topiary/${shared.id}`));
    assert.match(board.listCardEvents(shared.id).at(-1)!.reason, new RegExp(`Worktree removed by topiary purge-worktrees; branch topiary/${shared.id} kept because it is checked out in `));

    // Malformed config in the card's repository: Git can read nothing, so the worktree is left alone.
    rmSync(join(repo, ".git", "refs", "heads", "topiary", corrupt.id));
    writeFileSync(join(repo, ".git", "config"), "[core\n bad", { flag: "a" });
    const second2 = (await purgeOrphanWorktrees(data, board)).removed.find(item => item.cardId === corrupt.id)!;
    assert.match(second2.error!, /bad config/);
    assert.ok(existsSync(corrupt.path));
  } finally { f.close(); }
});

test("a branch that moves after the ancestry check is not deleted", { skip: process.platform === "win32" }, async () => {
  const f = fixture(), { board, data, repo, dir } = f;
  const previous = process.env.PATH;
  try {
    board.addRepo(repo);
    const card = f.archived("Moving");
    const tip = git(repo, "rev-parse", `topiary/${card.id}`);
    const moved = git(repo, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "pushed meanwhile");
    // A git on PATH that, once, moves the branch right after purge asks whether main holds it.
    const bin = join(dir, "bin"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), once = join(dir, "moved");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n"${real}" "$@"; rc=$?\ncase "$*" in *merge-base*--is-ancestor*) [ -f '${once}' ] || { touch '${once}'; "${real}" -C '${repo}' update-ref refs/heads/topiary/${card.id} ${moved}; } ;; esac\nexit $rc\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${previous}`;
    const [result] = (await purgeOrphanWorktrees(data, board)).removed;
    assert.ok(existsSync(once), "the branch was moved mid-purge");
    assert.deepEqual([result.branch, result.branchKept], ["kept", "it or main moved during the purge"]);
    assert.equal(git(repo, "rev-parse", `topiary/${card.id}`), moved, "the new tip is still on the branch");
  } finally { process.env.PATH = previous; f.close(); }
});

test("disk usage counts hard links once and sparse files by their blocks, and says when it could not count everything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-usage-"));
  try {
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(1024 * 1024, 1));
    const single = await diskUsage([dir]);
    assert.ok(single.complete && single.bytes >= 1024 * 1024, `counted ${single.bytes} bytes`);
    // The folder's own entry grows by a few bytes on tmpfs, which reports directory sizes, but the file is not counted twice.
    linkSync(join(dir, "big.bin"), join(dir, "big-link.bin"));
    const linked = (await diskUsage([dir])).bytes;
    assert.ok(linked - single.bytes < 4096, `the hard link added ${linked - single.bytes} bytes`);
    assert.deepEqual(await diskUsage([dir], Date.now() - 1), { bytes: 0, complete: false }, "a deadline in the past counts nothing");
    assert.deepEqual(await diskUsage([join(dir, "missing")]), { bytes: 0, complete: true }, "a path removed before the walk is not a failure");
    if (process.platform !== "win32") {
      // 100 MB long, nothing written: no blocks allocated, so it adds next to nothing.
      const sparse = openSync(join(dir, "sparse.bin"), "w");
      ftruncateSync(sparse, 100 * 1024 * 1024); closeSync(sparse);
      const withSparse = await diskUsage([dir]);
      assert.ok(withSparse.complete && withSparse.bytes - linked < 1024 * 1024, `the sparse file added ${withSparse.bytes - linked} bytes`);
    }
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = join(dir, "locked");
      mkdirSync(locked); writeFileSync(join(locked, "secret"), "x");
      chmodSync(locked, 0o000);
      try { assert.equal((await diskUsage([dir])).complete, false, "an unreadable folder makes the count incomplete"); }
      finally { chmodSync(locked, 0o700); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a card with a running agent review or other work is no orphan, and a card being purged cannot be restored, re-added or started", async () => {
  const f = fixture(), { board, data, repo, gone } = f;
  try {
    board.addRepo(repo);
    const goneBoard = board.addRepo(gone);
    await new Promise(resolve => setTimeout(resolve, 5));
    // A Review card on a board that is then removed, with an agent review still working in its worktree.
    const reviewed = board.createCard({ title: "Reviewed", body: "", repo: gone });
    board.setStatus(reviewed.id, "ready");
    const run = board.claim(reviewed.id);
    f.worktree(reviewed.id, gone);
    board.finish(run.id, "review", null);
    board.beginAutoReview(reviewed.id, run.id);
    board.archiveBoard(goneBoard.id);
    const archived = [f.archived("First"), f.archived("Second"), f.archived("Third")].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(orphanWorktrees(data, board).map(item => item.cardId), archived.map(item => item.id), "the reviewed card is skipped");
    assert.deepEqual(orphanWorktrees(data, board, id => id === archived[0].id).map(item => item.cardId), archived.slice(1).map(item => item.id), "busy cards are skipped");
    board.finishAutoReview(run.id, "needs_human", "");
    assert.ok(orphanWorktrees(data, board).some(item => item.cardId === reviewed.id && item.reason === "board removed"));

    // While each card is held, everything that would bring it back refuses; the last card, restored while the first is
    // held, is checked again at its turn and skipped.
    const purge = purgeOrphanWorktrees(data, board);
    let settled = false;
    void purge.finally(() => { settled = true; });
    const refused = new Set<string>(), busy = /removing this card's worktree/;
    let restoredLast = false;
    while (!settled) {
      for (const card of archived) if (board.isPurgingWorktree(card.id) && !refused.has(card.id)) {
        assert.throws(() => board.setArchived(repo, [card.id], false), busy);
        refused.add(card.id);
        if (!restoredLast && card.id === archived[0].id) { board.setArchived(repo, [archived[2].id], false); restoredLast = true; }
      }
      if (board.isPurgingWorktree(reviewed.id) && !refused.has(reviewed.id)) {
        assert.throws(() => board.addRepo(gone), busy);
        assert.throws(() => board.claim(reviewed.id), busy);
        refused.add(reviewed.id);
      }
      await tick();
    }
    const { removed } = await purge;
    assert.ok(restoredLast, "the first card was held long enough to restore the last");
    assert.deepEqual(refused, new Set([archived[0].id, archived[1].id, reviewed.id]));
    assert.deepEqual(removed.map(item => item.cardId).sort(), [archived[0].id, archived[1].id, reviewed.id].sort());
    assert.ok(existsSync(archived[2].path), "the card restored mid-purge keeps its worktree");
    assert.ok(!board.isPurgingWorktree(archived[0].id));
    assert.equal(board.setArchived(repo, [archived[0].id], false)[0].status, "done", "restoring works once the purge is done");
    assert.equal(board.addRepo(gone).id, goneBoard.id);
  } finally { f.close(); }
});
