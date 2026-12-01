import { execFile } from "node:child_process";
import { execFileSync } from "./blocking.js";

// Local-mode boards never push, but their `main` should still track the shared repository when there is one.
// These helpers fetch `origin` best-effort: being offline is a warning, never a block.

function git(site: string, repo: string, args: string[], timeout?: number) {
  return execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}
/** `git` without blocking the server, for Approve: a fetch waits on the network, and updating main runs hooks. */
function gitAsync(repo: string, args: string[], timeout?: number): Promise<string> {
  return new Promise((resolve, reject) => execFile("git", ["-C", repo, ...args], { encoding: "utf8", timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout.trim())));
}

export function hasOrigin(repo: string): boolean {
  try { git("origin.hasOrigin.remote", repo, ["remote", "get-url", "origin"]); return true; } catch { return false; }
}

const fetchArgs = ["fetch", "origin", "--prune", "--quiet"];
function fetchWarning(error: unknown, timeoutMs: number): string {
  const failure = error as { stderr?: Buffer | string; code?: string; signal?: string };
  const detail = failure.code === "ETIMEDOUT" || failure.signal === "SIGTERM" ? `timed out after ${Math.round(timeoutMs / 1000)}s`
    : (failure.stderr?.toString() || String(error)).trim().slice(0, 500);
  return `git fetch origin failed (${detail}); continuing with the last fetched origin/main`;
}
/** `git fetch origin` with a bounded timeout. Returns a warning instead of throwing when the fetch fails. */
export function fetchOriginBestEffort(repo: string, timeoutMs = 30_000): string | null {
  try { git("origin.fetchOriginBestEffort.fetch", repo, fetchArgs, timeoutMs); return null; }
  catch (error) { return fetchWarning(error, timeoutMs); }
}
/** `fetchOriginBestEffort` without blocking the server. */
export async function fetchOriginBestEffortAsync(repo: string, timeoutMs = 30_000): Promise<string | null> {
  try { await gitAsync(repo, fetchArgs, timeoutMs); return null; }
  catch (error) { return fetchWarning(error, timeoutMs); }
}

/** Commits on `ref` not on origin/main (`ahead`) and the reverse (`behind`), or null when origin/main is unknown. */
export function compareWithOriginMain(repo: string, ref = "main"): { ahead: number; behind: number } | null {
  try { git("origin.compareWithOriginMain.rev-parse", repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]); } catch { return null; }
  const [ahead, behind] = git("origin.compareWithOriginMain.rev-list", repo, ["rev-list", "--left-right", "--count", `${ref}...refs/remotes/origin/main`]).split(/\s+/).map(Number);
  return { ahead, behind };
}

/**
 * Brings local main level with origin/main when it is behind: a fast-forward, or a rebase of unpushed local commits
 * onto it. Only from a clean tracked checkout. A rebase that conflicts is aborted so main is left as it was.
 * Returns what it did, or null when it did not touch main (the caller then reports `behindOriginMessage`).
 * `beforeWrite` runs with no await before the merge or rebase, and throws to stop it.
 */
export async function syncMainWithOrigin(repo: string, state: { ahead: number; behind: number }, beforeWrite: () => void): Promise<string | null> {
  if (!state.behind) return null;
  try { if (await gitAsync(repo, ["status", "--porcelain", "--untracked-files=no"])) return null; }
  catch { return null; }
  // Git updates whatever the root has checked out, and the checkout can change during the await above. A refusal throws.
  beforeWrite();
  if (!state.ahead) {
    try { await gitAsync(repo, ["merge", "--ff-only", "--quiet", "refs/remotes/origin/main"]); }
    catch { return null; }
    return `Fast-forwarded main over ${state.behind} commit${state.behind === 1 ? "" : "s"} from origin/main`;
  }
  try { await gitAsync(repo, ["rebase", "refs/remotes/origin/main"]); }
  catch { try { await gitAsync(repo, ["rebase", "--abort"]); } catch { /* Nothing in progress. */ } return null; }
  return `Rebased ${state.ahead} local commit${state.ahead === 1 ? "" : "s"} on main onto origin/main`;
}

/** Why approving into local main must wait, or null. Ahead of origin/main is fine; behind or diverged is not. */
export function behindOriginMessage(repo: string, state: { ahead: number; behind: number }): string | null {
  if (!state.behind) return null;
  const count = `${state.behind} commit${state.behind === 1 ? "" : "s"}`;
  if (state.ahead) return `Local main has diverged from origin/main (${state.ahead} local, ${count} behind). Reconcile main with origin/main at ${repo}, then approve again`;
  return `Local main is ${count} behind origin/main. Update main first (git -C ${repo} merge --ff-only origin/main), then refresh the diff and approve again`;
}
