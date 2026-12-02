import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "./blocking.js";
import { safeGitOutput, gitOutputStream } from "./secrets.js";

// Topiary writes the repository root's main itself in four places: Approve's merge, bringing main level with origin
// before it, resetting main to origin/main, and a pull-request board's fast-forward after a sync. Each moves main
// through `moveRootMain`, so none can move another branch the root has checked out meanwhile.

/**
 * Git off the event loop: `read-tree` runs filters and fsmonitor, and the ref update the reference-transaction hook.
 * The error keeps the last 4,000 characters of Git's output, redacted first.
 */
function run(repo: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) =>
      error ? reject(new Error(`${args[0]} failed: ${error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "Git output exceeded its buffer" : safeGitOutput(stderr || stdout || error.message).trim().slice(-4000)}`)) : resolve(stdout));
  });
}

/** The branch checked out at `repo`, or "" for a detached HEAD. `symbolic-ref` reads no index, so it runs no repository program. */
export function rootBranch(repo: string): string {
  try { return execFileSync("root-main.rootBranch.symbolic-ref", "git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
}
/**
 * Refuses unless the root has main checked out at `tip`. Call it with no await before a write to the root: any await
 * lets the checkout change, and Git writes whichever branch the root has checked out.
 */
function requireRootOnMain(repo: string, tip: string): void {
  const head = rootBranch(repo);
  if (head !== "main") throw new Error(`The repository root left main while Topiary was updating it (it is ${head ? `on ${head}` : "in detached HEAD"}), so Topiary stopped. Check out main at ${repo}, then try again`);
  const main = execFileSync("root-main.requireRootOnMain.main", "git", ["-C", repo, "rev-parse", "refs/heads/main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (main !== tip) throw new Error("Main moved while Topiary was updating it, so Topiary stopped; try again");
}

/** Git would not update the files at the repository root (a local change or an untracked file was in the way); nothing moved. */
export class FilesRefused extends Error {}

/**
 * Paths an update from tree `from` to tree `to` would create in `worktree` where a local file already sits that Git
 * does not track, such as an ignored `.env` that main starts tracking: anything already on disk at an added path, or a
 * file `from` does not lose where an added path needs a directory. `read-tree -u` would overwrite those without asking.
 */
async function ignoredCollisions(worktree: string, from: string, to: string): Promise<string[]> {
  const [added, deleted] = [[] as string[], new Set<string>()];
  const fields = (await run(worktree, ["diff", "--no-renames", "--name-status", "-z", "--diff-filter=AD", from, to])).split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === "A") added.push(fields[i + 1]); else deleted.add(fields[i + 1]);
  const kind = (path: string) => { try { return lstatSync(join(worktree, path)).isDirectory() ? "dir" : "file"; } catch { return ""; } };
  const others = (await run(worktree, ["ls-files", "--others", "--directory", "-z"])).split("\0").filter(Boolean);
  return added.filter(path => {
    const parts = path.split("/"), parent = (i: number) => parts.slice(0, i + 1).join("/");
    if (kind(path) === "dir" && [...deleted].some(old => old.startsWith(path + "/"))) return others.some(other => other === path || other.startsWith(path + "/"));
    return !!kind(path) || parts.slice(0, -1).some((_, i) => kind(parent(i)) === "file" && !deleted.has(parent(i)));
  });
}

/** Prepare the named ref update before writing files. After the prepare hook returns, recheck the
 * checkout and authorization under Git's ref locks. The index and worktree are not part of that transaction.
 */
export async function moveRootMain(repo: string, from: string, to: string, kind: "merge" | "rebase" | "reset", allowed: () => void): Promise<void> {
  const paths = (await run(repo, ["rev-parse", ...["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"].flatMap(name => ["--git-path", name])])).trimEnd().split("\n");
  const check = () => {
    allowed(); requireRootOnMain(repo, from);
    if (paths.some(path => existsSync(resolve(repo, path)))) throw new FilesRefused("A merge, rebase, cherry-pick or revert is in progress at the repository root");
  };
  if (kind === "merge") await run(repo, ["merge-base", "--is-ancestor", from, to]);
  const checkCollisions = async () => {
    const collisions = await ignoredCollisions(repo, from, to);
    if (collisions.length) throw new FilesRefused(`${kind} failed: it would overwrite files Git does not track at ${repo}: ${collisions.slice(0, 10).join(", ")}. Move them aside, then try again`);
  };
  check();
  const child = spawn("git", ["-C", repo, "update-ref", "--stdin", "-m", `${kind}: Topiary moved main to ${to}`], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<number | null>(done => child.once("close", done));
  let failure = "";
  const errors = gitOutputStream();
  child.stderr.setEncoding("utf8").on("data", chunk => { failure = (failure + errors.write(chunk)).slice(-4000); });
  child.on("error", error => { failure = safeGitOutput(error.message); });
  child.stdin.on("error", () => {}); // An early Git failure closes stdin too. Report its stderr.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let filesWritten = false, committed = false;
  try {
    child.stdin.write(`start\nupdate refs/heads/main ${to} ${from}\nupdate ORIG_HEAD ${from}\nprepare\n`);
    const expect = async (reply: string) => {
      if ((await lines.next()).value !== reply) { child.stdin.end(); await closed; throw new Error(`update-ref failed: ${failure + errors.end() || "unexpected transaction response"}`); }
    };
    await expect("start: ok");
    await expect("prepare: ok");
    await checkCollisions();
    check();
    try { await run(repo, ["read-tree", "-m", "-u", from, to]); }
    catch (error) { throw new FilesRefused((error as Error).message.replace(/^read-tree failed/, `${kind} failed`)); }
    filesWritten = true;
    check();
    child.stdin.end("commit\n");
    await expect("commit: ok");
    committed = true;
  } finally {
    try {
      if (filesWritten && !committed) {
        // Never compensate on a different branch or after main has moved.
        requireRootOnMain(repo, from);
        await run(repo, ["read-tree", "-m", "-u", to, from]);
      }
    } finally { if (!child.stdin.writableEnded) child.stdin.end(); await closed; }
  }
  // The hook's output and exit status change nothing, as with `merge`.
  if (kind === "merge") await new Promise(resolve => spawn("git", ["-C", repo, "hook", "run", "--ignore-missing", "post-merge", "--", "0"], { stdio: "ignore" }).on("close", resolve).on("error", resolve));
}
