import { execFile, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "./blocking.js";
import { redactedTail } from "./secrets.js";

// Topiary writes the repository root's main itself in four places: Approve's merge, bringing main level with origin
// before it, resetting main to origin/main, and a pull-request board's fast-forward after a sync. Each moves main
// through `moveRootMain`, so none can move another branch the root has checked out meanwhile.

/**
 * Git off the event loop: `read-tree` runs filters and fsmonitor, and the ref update the reference-transaction hook.
 * `input` goes to Git's standard input. The error keeps the last 4,000 characters of Git's output, redacted first.
 */
function run(repo: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) =>
      error ? reject(new Error(`${args[0]} failed: ${redactedTail((stderr || stdout || error.message).trim(), 4000)}`)) : resolve(stdout));
    if (input !== undefined) { child.stdin!.on("error", () => {}); child.stdin!.end(input); }
  });
}

/** The branch checked out at `repo`, or "" for a detached HEAD. `symbolic-ref` reads no index, so it runs no repository program. */
export function rootBranch(repo: string): string {
  try { return execFileSync("rootMain.rootBranch.symbolic-ref", "git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
}
/**
 * Refuses unless the root has main checked out at `tip`. Call it with no await before a write to the root: any await
 * lets the checkout change, and Git writes whichever branch the root has checked out.
 */
function requireRootOnMain(repo: string, tip: string): void {
  const head = rootBranch(repo);
  if (head !== "main") throw new Error(`The repository root left main while Topiary was updating it (it is ${head ? `on ${head}` : "in detached HEAD"}), so Topiary changed nothing there. Check out main at ${repo}, then try again`);
  const main = execFileSync("rootMain.requireRootOnMain.main", "git", ["-C", repo, "rev-parse", "refs/heads/main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (main !== tip) throw new Error("Main moved while Topiary was updating it, so Topiary changed nothing there; try again");
}

/** Git would not update the files at the repository root (a local change or an untracked file was in the way); nothing moved. */
export class FilesRefused extends Error {}

/**
 * Paths an update from tree `from` to tree `to` would create in `worktree` where a local file already sits that Git
 * does not track, such as an ignored `.env` that main starts tracking: anything already on disk at an added path, or a
 * file `from` does not lose where an added path needs a directory. `read-tree -u` would overwrite those without asking.
 */
export async function ignoredCollisions(worktree: string, from: string, to: string): Promise<string[]> {
  const [added, deleted] = [[] as string[], new Set<string>()];
  const fields = (await run(worktree, ["diff", "--no-renames", "--name-status", "-z", "--diff-filter=AD", from, to])).split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === "A") added.push(fields[i + 1]); else deleted.add(fields[i + 1]);
  const kind = (path: string) => { try { return lstatSync(join(worktree, path)).isDirectory() ? "dir" : "file"; } catch { return ""; } };
  return added.filter(path => {
    const parts = path.split("/"), parent = (i: number) => parts.slice(0, i + 1).join("/");
    return !!kind(path) || parts.slice(0, -1).some((_, i) => kind(parent(i)) === "file" && !deleted.has(parent(i)));
  });
}

/**
 * Moves the repository root's main from `from` to `to`. Its files go first, with `read-tree -m -u`, which keeps local
 * changes and refuses to overwrite them or untracked files (ignored ones too, see `ignoredCollisions`) as
 * `merge --ff-only --no-overwrite-ignore` and `reset --keep` do. Then main moves by name, only from `from`. Git writes
 * whichever branch the root has checked out when it gets there, and the checkout can change while hooks, filters and
 * fsmonitor run, so main is never reached through HEAD and no other branch moves.
 *
 * `allowed` throws to stop. It, and the check that the root is still on main at `from`, run with no await before each
 * write, so only Git's own start-up is left between the last check and the ref update; a HEAD that changed even then is
 * caught after it, and main is moved back. On any failure the files go back to `from`. A `merge` runs the post-merge
 * hook after, as `merge --ff-only` does. Throws `FilesRefused` when Git would not update the files.
 */
export async function moveRootMain(repo: string, from: string, to: string, kind: "merge" | "rebase" | "reset", allowed: () => void): Promise<void> {
  const check = () => { allowed(); requireRootOnMain(repo, from); };
  // `read-tree -u` overwrites ignored files where `merge --no-overwrite-ignore` refuses, so they are looked for first.
  const collisions = await ignoredCollisions(repo, from, to);
  if (collisions.length) throw new FilesRefused(`${kind} failed: it would overwrite files Git does not track at ${repo}: ${collisions.slice(0, 10).join(", ")}${collisions.length > 10 ? ", …" : ""}. Move them aside, then try again`);
  check();
  try { await run(repo, ["read-tree", "-m", "-u", from, to]); }
  catch (error) { throw new FilesRefused((error as Error).message.replace(/^read-tree failed/, `${kind} failed`)); }
  try {
    check();
    try { await run(repo, ["update-ref", "--stdin", "-m", `${kind}: Topiary moved main to ${to}`], `update refs/heads/main ${to} ${from}\nupdate ORIG_HEAD ${from}\n`); }
    catch (error) {
      // Name what changed when it can be seen; otherwise Git's own reason.
      check();
      throw error;
    }
    if (rootBranch(repo) !== "main") {
      await run(repo, ["update-ref", "-m", `${kind}: Topiary moved main back; the root left main`, "refs/heads/main", from, to]);
      check();
    }
  } catch (error) {
    try { await run(repo, ["read-tree", "-m", "-u", to, from]); }
    catch { throw new Error(`${(error as Error).message}. Topiary could not put back the files it had updated at ${repo}; check them before trying again`); }
    throw error;
  }
  // The hook's output and exit status change nothing, as with `merge`.
  if (kind === "merge") await new Promise(resolve => spawn("git", ["-C", repo, "hook", "run", "--ignore-missing", "post-merge", "--", "0"], { stdio: "ignore" }).on("close", resolve).on("error", resolve));
}
