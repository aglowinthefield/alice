import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { lstat, readdir, rm, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Board } from "./board.js";

/**
 * Card worktrees in `<data dir>/worktrees/<card id>` that no live card can use: the card is archived, its board was
 * removed, or no card has that ID. Archiving a card or removing its board never touches its worktree or branch, since
 * both can be undone, so these pile up; `topiary doctor` reports them and `topiary purge-worktrees --yes` removes them.
 * Attachments follow the same rule and have their own purge (`topiary purge-attachments`).
 */
export type OrphanReason = "archived" | "board removed" | "no card";
export type OrphanWorktree = { cardId: string; path: string; reason: OrphanReason };
/**
 * `kept` says why a worktree was left in place, and `error` why removing it failed. A removed worktree whose branch
 * stayed says why in `branchKept`.
 */
export type PurgedWorktree = OrphanWorktree & { branch: "deleted" | "kept" | "none"; kept?: string; branchKept?: string; error?: string };

type Cards = Pick<Board, "getCard" | "listRepos" | "listAutoReviewJobs" | "getApproval">;
/** Something outside the board still working in a card's worktree: a discussion reply, a PR readiness check, a push. */
type Busy = (cardId: string) => boolean;
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function orphanReason(board: Cards, repos: Set<string>, cardId: string, busy: Busy): OrphanReason | null {
  const card = board.getCard(cardId);
  if (!card) return "no card";
  // Removing a board is allowed while a card is in Review, so an agent review or an approval can still be working in the worktree.
  if (card.status === "running" || card.status === "interrupted" || busy(cardId) || board.getApproval(cardId) || board.listAutoReviewJobs(cardId).some(job => job.state === "running")) return null;
  if (!repos.has(card.repo)) return "board removed";
  return card.status === "archived" ? "archived" : null;
}

/** The orphaned card worktrees, sorted by card ID. Only directories named like a card ID count, so stray files a hook left in the folder are ignored. */
export function orphanWorktrees(dataDir: string, board: Cards, busy: Busy = () => false): OrphanWorktree[] {
  const root = join(dataDir, "worktrees");
  if (!existsSync(root)) return [];
  const repos = new Set(board.listRepos());
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && CARD_ID.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const reason = orphanReason(board, repos, entry.name, busy);
    return reason ? [{ cardId: entry.name, path: join(root, entry.name), reason }] : [];
  });
}

/**
 * Disk space allocated under `paths`, counting a hard-linked file once (dependency installs often hard-link), as `du`
 * does. A sparse file counts only its allocated blocks. A worktree with `node_modules` holds hundreds of thousands of
 * files, so the walk stops at `deadline` (epoch ms). `complete` is false when it stopped early or could not read
 * something; a file deleted mid-walk is not a failure. Directories are walked a few at a time to bound memory.
 */
export async function diskUsage(paths: string[], deadline = Infinity): Promise<{ bytes: number; complete: boolean }> {
  const queue = [...paths], seen = new Set<string>();
  let bytes = 0, busy = 0, unreadable = false;
  const failed = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") unreadable = true; return null; };
  const worker = async () => {
    while (Date.now() < deadline) {
      const path = queue.pop();
      if (path === undefined) {
        if (!busy) return;
        await new Promise(resolve => setImmediate(resolve));
        continue;
      }
      busy++;
      try {
        const stat = await lstat(path).catch(failed);
        if (!stat) continue;
        if (stat.nlink > 1 && !stat.isDirectory()) {
          const key = `${stat.dev}:${stat.ino}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        // Windows reports no block counts, so the file's length stands in there.
        bytes += process.platform === "win32" ? stat.size : stat.blocks * 512;
        if (stat.isDirectory()) for (const name of await readdir(path).catch(failed) ?? []) queue.push(join(path, name));
      } finally { busy--; }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return { bytes, complete: !queue.length && !busy && !unreadable };
}

type GitError = Error & { exitCode?: number };
function git(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { encoding: "utf8", timeout: 600_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => error ? reject(Object.assign(new Error((stderr || error.message).trim().slice(0, 1000)), { exitCode: typeof error.code === "number" ? error.code : undefined })) : resolve(stdout.trim()));
    if (input !== undefined) child.stdin?.end(input);
  });
}
/** Runs git and returns its output, or null when it exits 1, which these commands use for "no such thing". Anything else throws. */
const gitOrNone = (args: string[]) => git(args).catch((error: GitError) => { if (error.exitCode === 1) return null; throw error; });

/**
 * The commit a worktree has checked out, or "" when its branch has no commit yet. Throws when Git can't say, such as
 * for a corrupt ref: an unreadable HEAD is never taken for an empty one.
 */
async function checkedOut(path: string): Promise<string> {
  const head = await gitOrNone(["-C", path, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head) return head;
  // A detached HEAD always resolves, so only a branch with no ref at all is unborn.
  const ref = await gitOrNone(["-C", path, "symbolic-ref", "-q", "HEAD"]);
  if (ref && (await gitOrNone(["-C", path, "show-ref", ref])) === null) return "";
  throw new Error("Git cannot read the commit it has checked out");
}

const kept = (orphan: OrphanWorktree, why: string): PurgedWorktree => ({ ...orphan, branch: "none", kept: why });

/**
 * Removes one orphan with its `topiary/<card id>` branch. Uncommitted changes in the worktree are lost, but no commit
 * or repository is, and anything Git cannot read is left alone:
 * - A folder is deleted without Git only when it has no Git data of its own (no `.git`) or its `.git` file points at
 *   a repository that is gone. A `.git` folder means a repository of its own, which stays.
 * - A worktree with submodule Git data stays, since removing it deletes the submodules' own commits.
 * - A worktree whose checked-out commit is on no branch or tag (a commit made on a detached HEAD) stays.
 * - The branch goes only when `main` or `origin/main` holds it, it is checked out nowhere, and neither ref moved since
 *   that check (one `update-ref` transaction). `git branch -d` would also accept its upstream or whatever the main
 *   checkout has out, which can hold commits main lacks. A kept branch costs no disk; the card's next run checks it out.
 * Branches the agent made inside the worktree stay.
 */
async function removeOrphan(orphan: OrphanWorktree): Promise<PurgedWorktree> {
  const dotGit = join(orphan.path, ".git"), link = lstatSync(dotGit, { throwIfNoEntry: false });
  if (link?.isDirectory()) return kept(orphan, "it is a Git repository of its own, not a linked worktree");
  if (link && !link.isFile()) return kept(orphan, "its .git is neither a file nor a folder");
  const linked = link && /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
  if (link && !linked) return kept(orphan, "its .git file names no repository");
  if (!linked || !existsSync(resolve(orphan.path, linked))) {
    await rm(orphan.path, { recursive: true, force: true });
    return { ...orphan, branch: "none" };
  }
  // From here Git must read everything; any failure throws and leaves the worktree alone.
  const [top, common, own] = (await git(["-C", orphan.path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"])).split("\n");
  if (realpathSync.native(top) !== realpathSync.native(orphan.path)) throw new Error(`Git places this folder inside ${top}`);
  const submodules = (await git(["-C", orphan.path, "submodule", "status", "--recursive"])).split("\n").filter(line => line && !line.startsWith("-"));
  if (submodules.length || existsSync(join(own, "modules"))) return kept(orphan, "it has submodules, whose own Git data removing it would delete");
  const repo = (...args: string[]) => ["--git-dir", common, ...args];
  const head = await checkedOut(orphan.path);
  // Every ref survives the purge except the card branch, which only goes when main holds it, so any ref will do.
  if (head && !(await git(repo("for-each-ref", "--count=1", "--contains", head, "--format=%(refname)")))) {
    return kept(orphan, `its checked-out commit ${head.slice(0, 12)} is on no branch or tag`);
  }
  const ref = `refs/heads/topiary/${orphan.cardId}`, tip = await gitOrNone(repo("rev-parse", "--verify", "--quiet", ref));
  await git(repo("worktree", "remove", "--force", orphan.path));
  if (!tip) return { ...orphan, branch: "none" };
  // The worktree is gone now, so a branch that can't be deleted is reported as kept, never as a failed removal.
  const branchKept = (why: string): PurgedWorktree => ({ ...orphan, branch: "kept", branchKept: why });
  try {
    let main: [string, string] | null = null;
    for (const name of ["refs/heads/main", "refs/remotes/origin/main"]) {
      const value: string | null = main ? null : await gitOrNone(repo("rev-parse", "--verify", "--quiet", name));
      if (value && (await gitOrNone(repo("merge-base", "--is-ancestor", tip, value))) !== null) main = [name, value];
    }
    if (!main) return branchKept("main lacks its commits");
    const elsewhere = (await git(repo("worktree", "list", "--porcelain"))).split("\n\n").find(entry => entry.split("\n").includes(`branch ${ref}`));
    if (elsewhere) return branchKept(`it is checked out in ${elsewhere.split("\n")[0].replace(/^worktree /, "")}`);
    try { await git(repo("update-ref", "--stdin"), `verify ${main[0]} ${main[1]}\ndelete ${ref} ${tip}\n`); }
    catch { return branchKept("it or main moved during the purge"); }
    return { ...orphan, branch: "deleted" };
  } catch (error) { return branchKept(error instanceof Error ? error.message : String(error)); }
}

const freeBytes = async (path: string) => { try { const fs = await statfs(path); return fs.bavail * fs.bsize; } catch { return 0; } };

/**
 * Removes every orphaned worktree, one at a time, and records each removal in the card's history. Each card is checked
 * again and held on the board in one synchronous step, so between that check and the end of its removal nothing can
 * restore the card, re-add its board, or start a run or review on it. `freedBytes` is the change in the disk's free
 * space, which is what removing shared or copy-on-write files really returns.
 */
export async function purgeOrphanWorktrees(dataDir: string, board: Cards & Pick<Board, "noteCard" | "holdForWorktreePurge" | "releaseWorktreePurge">, busy: Busy = () => false): Promise<{ removed: PurgedWorktree[]; freedBytes: number }> {
  const root = join(dataDir, "worktrees"), before = await freeBytes(root), removed: PurgedWorktree[] = [];
  for (const orphan of orphanWorktrees(dataDir, board, busy)) {
    if (orphanReason(board, new Set(board.listRepos()), orphan.cardId, busy) !== orphan.reason || !board.holdForWorktreePurge(orphan.cardId)) continue;
    let result: PurgedWorktree;
    try { result = await removeOrphan(orphan); }
    catch (error) { result = { ...orphan, branch: "none", error: error instanceof Error ? error.message : String(error) }; }
    finally { board.releaseWorktreePurge(orphan.cardId); }
    removed.push(result);
    if (orphan.reason !== "no card" && !result.error && !result.kept) {
      const branch = `topiary/${orphan.cardId}`;
      board.noteCard(orphan.cardId, `Worktree removed by topiary purge-worktrees${result.branch === "deleted" ? `, with branch ${branch}` : result.branch === "kept" ? `; branch ${branch} kept because ${result.branchKept}, and the next run checks it out again` : ""}; any uncommitted changes in it are gone`);
    }
  }
  return { removed, freedBytes: Math.max(0, (await freeBytes(root)) - before) };
}
