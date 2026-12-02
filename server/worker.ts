import type { ChildProcess } from "node:child_process";
import { execFileSync } from "./blocking.js";
import { command, killTree, spawnTree, worktrunkVersion } from "./platform.js";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initialPiStreamState, INVALID_STREAM, reducePiLine, stuckTool, type LiveActivity, type PiEffect } from "./pi-events.js";
import { piModelArgs, type AgentPhase } from "../shared/agent-models.js";
import { attachmentsPrompt, evidencePrompt } from "./attachments.js";
import { Board, RunLimitError, type Card, type CiFeedbackSource, type Run } from "./board.js";
import { classifyProviderFailure, describeProviderFailure, type ProviderFailureKind } from "./provider-failure.js";
import { isRunTimeout } from "./failure-summary.js";
import { runCostExceeded } from "./repo-limits.js";
import { STUCK_MESSAGE, StuckDetector } from "./stuck.js";
import { applyCatchUp, CatchUpChanged, CatchUpGitError, operationInProgress, planCatchUp, runProcess, type OnSpawn, type Planned } from "./catch-up.js";
import { redact, redactedTail } from "./secrets.js";

/**
 * What the worktree's uncommitted work looks like now: the changed and untracked paths with a hash of each file's
 * content. It changes whenever a turn edits a file, whichever tool did it, including an edit that keeps the line count
 * and a write to a file that was already untracked. Null when Git cannot answer, so a Git hiccup is not a change.
 */
function worktreeFingerprint(worktree: string): string | null {
  const gitOut = (site: string, args: string[], input?: string) => execFileSync(site, "git", ["-C", worktree, ...args], { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  try {
    const paths = [
      ...gitOut("worker.worktreeFingerprint.diff", ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]).split("\0"),
      ...gitOut("worker.worktreeFingerprint.ls-files", ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
    ].filter(Boolean).sort();
    // Deleted paths and directories (submodules) have no content to hash; their names alone are in the fingerprint.
    // `--stdin-paths` reads one path per line, so a name holding a newline is left to the name list too.
    const files = paths.filter(path => !path.includes("\n") && statSync(join(worktree, path), { throwIfNoEntry: false })?.isFile());
    return `${paths.join("\0")}\n${files.length ? gitOut("worker.worktreeFingerprint.hash-object", ["hash-object", "--no-filters", "--stdin-paths"], `${files.join("\n")}\n`) : ""}`;
  } catch { return null; }
}

function git(site: string, repo: string, ...args: string[]) {
  return execFileSync(site, "git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Unmerged paths in a worktree mid-merge or mid-rebase, read NUL-delimited so names keep their real spelling instead of Git's quoting. */
function unmergedFiles(repo: string): string[] {
  return execFileSync("worker.unmergedFiles.diff", "git", ["-C", repo, "diff", "--name-only", "-z", "--diff-filter=U"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\0").filter(Boolean);
}

function fetchOrigin(repo: string) {
  try { execFileSync("worker.fetchOrigin.fetch", "git", ["-C", repo, "fetch", "origin", "--prune", "--quiet"], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); }
  catch (error) { throw new Error(`git fetch origin failed: ${redact(((error as { stderr?: Buffer }).stderr?.toString() || String(error)).trim()).slice(0, 2000)}`); }
}
function isAncestor(site: string, repo: string, ancestor: string, descendant: string) {
  try { execFileSync(site, "git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore" }); return true; }
  catch (error) { if ((error as { status?: number }).status === 1) return false; throw error; }
}

// Anthropic's classifier sometimes blocks a long run as "reverse engineering or duplicating model outputs". The
// per-tool-call narration the prompt asks for may be the trigger, so a blocked run is retried once without it.
const NARRATION = "As you work, before each tool call or group of calls, write one plain sentence saying what you are checking or doing and why, and after a result that changes your plan, one sentence on what you learned. Keep each to a single sentence about intent and findings, not the command itself. ";
const PLAIN_RETRY = "An earlier attempt on this card was blocked by the model provider partway through, so this is a fresh session. The worktree may already hold that attempt's partial changes: check `git status` and `git diff` first and build on them. Do not narrate before tool calls; write prose only for the final report. ";
export function isOutputDuplicationBlock(error: string | null): boolean {
  return !!error && /violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs/i.test(error);
}

type HandedOff = { headSha: string; failures: string; source: CiFeedbackSource };
/** What `catchUp` adds to the prompt, and whether the agent must bring the work onto current main itself. */
type CaughtUp = { prompt: string; behind: boolean };

/** The latest run's session was rejected by the provider, so resuming it would fail the same way. Recover in a fresh session. */
export class PoisonedSessionError extends Error {
  constructor(readonly cardId: string, readonly runId: string, detail: string) {
    super(`The provider rejected this card's Pi session history (${detail}). Resuming it would fail again; recover this card in a fresh session instead (worktree and changes are kept).`);
  }
}

/**
 * The first step of an attempt Topiary could not bring up to date with main itself (`why` says what stopped it): the
 * agent brings the card's work onto current main before anything else. `tip` is main's tip, when known.
 */
export function currentMainInstructions(prMode: boolean, tip: string, why: string): string {
  const at = tip ? ` (${tip})` : "";
  return prMode
    ? `origin/main${at} has moved past this card's branch, and Topiary could not bring the branch up to date itself: ${why}. Before anything else, make the card branch contain current origin/main: if the card's work is uncommitted, stash it first (\`git stash push --include-untracked\`), then merge origin/main into the card branch and commit the merge there (Topiary pushes it after Approve), then \`git stash pop\`, resolving conflicts in the working tree and leaving the card's work uncommitted as it was. \`git merge-base --is-ancestor origin/main HEAD\` confirms it. Resolve conflicts that are mechanical; if one needs a product or design decision, run \`git merge --abort\` (a conflicting \`git stash pop\` keeps the stash, so nothing is lost) and explain the decision. Then check the card's work still does what the card asks on current main, re-run the checks, and report what main's changes affected.`
    : `The local \`main\`${at} has moved past this card's branch, and Topiary could not bring the worktree up to date itself: ${why}. Before anything else, bring this worktree up to date with the current local \`main\`, keeping the card's work, which is uncommitted here: for example \`git stash push --include-untracked\`, then \`git rebase main\` (or \`git merge main\` if the branch already carries a merge commit), then \`git stash pop\`, resolving any conflicts in the working tree. Do not commit the card's work. If a conflict needs a product or design decision, leave it unresolved (a conflicting \`git stash pop\` keeps the stash, so nothing is lost) and explain the decision. Then check the card's work still does what the card asks on current main, re-run the checks, and report what main's changes affected.`;
}
/**
 * The ground rules for an attempt that starts with `currentMainInstructions`. They replace the usual ban on staging,
 * committing and merging with permission for exactly the card-branch update those instructions ask for, and keep
 * main, pushes and anything external off limits.
 */
export function currentMainRules(prMode: boolean): string {
  return prMode
    ? "This is an implementation attempt on current main. You are authorized to merge origin/main into the card branch and to stage and commit that merge, and your fixes on top of it, on the card branch only; Topiary pushes them after Approve. Do not change main, push, create a PR, deploy, or post externally."
    : "This is an implementation attempt on current main. You are authorized to stash, rebase or merge local `main` into the card branch in this worktree, as described above, so the card's work sits on current main; leave the card's own work uncommitted, since Topiary commits it after Approve. Do not change main, push, create a PR, deploy, or post externally.";
}
function revParseOrEmpty(cwd: string, ref: string): string {
  try { return git("worker.revParseOrEmpty.rev-parse", cwd, "rev-parse", "--verify", "--quiet", ref); } catch { return ""; }
}
const RECOVERY = "The earlier Pi session for this card was rejected by the model provider (invalid message history), so this is a fresh session that has none of its conversation. The card's worktree, branch and uncommitted edits are untouched and may hold that session's partial work: check `git status` and `git diff` first and build on them rather than starting over. Do not discard or reset existing changes. ";

/**
 * A longer work prompt goes to Pi in a file. Windows caps a whole command line at 32,767 characters and its quoting can
 * double a prompt's length, so this leaves about 2,000 for the other arguments; Linux allows 128 KiB per argument.
 */
const maxInlinePromptChars = 15_000;
/** Sent instead of the task prompt to the attempt that continues a timed-out run's session, which already holds the task. */
export function continuationMessage(timedOut: Run): string {
  return `You ran out of time on the previous attempt: Topiary stopped attempt ${timedOut.attempt} at its run time limit. This attempt continues the same session with a fresh time limit, so the earlier instruction to stop starting new work no longer applies. Check \`git status\` and \`git diff\` to see where the work stands, then finish the remaining work and write your report as the first message of this session describes: what changed, what you verified, what remains, and any Follow-ups.`;
}

const TIMEOUT_FRESH = "An earlier attempt on this card ran out of time and Topiary stopped it, and its Pi session could not be found, so this is a fresh session that has none of its conversation. The card's worktree, branch and uncommitted edits are untouched and may hold that attempt's partial work: check `git status` and `git diff` first and build on them rather than starting over. Do not discard or reset existing changes. ";

/**
 * True when the run's Pi session file is still there, is the session the run used, and still holds the task: a header
 * and at least one complete user message Pi will load. Pi skips lines SIGTERM cut short, so a session whose only user
 * message was truncated loads with no conversation, and continuing it would send the continuation without the task.
 */
export function sessionIntact(run: Run): boolean {
  if (!run.sessionFile) return false;
  let fd: number | undefined;
  try {
    fd = openSync(run.sessionFile, "r");
    const buffer = Buffer.alloc(1024 * 1024);
    let pending = "", header = false, bytes: number;
    // null keeps reading; true or false is the answer. Malformed lines are skipped, as Pi skips them.
    const accept = (line: string): boolean | null => {
      if (!line.trim()) return null;
      let entry: { type?: unknown; id?: unknown; message?: { role?: unknown } };
      try { entry = JSON.parse(line); } catch { return null; }
      if (!header) { header = true; return entry?.type === "session" && entry.id === run.sessionId ? null : false; }
      return entry?.type === "message" && entry.message?.role === "user" ? true : null;
    };
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      pending += buffer.toString("utf8", 0, bytes);
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const verdict = accept(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (verdict !== null) return verdict;
      }
    }
    return accept(pending) === true;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export type { LiveActivity };

// Screenshots read back into a session make single events several MB; the cap only guards against a runaway line.
const MAX_PI_EVENT_BYTES = 500_000_000;

/** How long before the run timeout Topiary asks Pi to stop and report, so a killed run still leaves a report. */
const wrapUpLeadMinutes = 10;
/** The Pi extension that steers a running session with Topiary's wrap-up message (JSON mode reads no stdin). */
const wrapUpExtension = join(import.meta.dirname, "..", "scripts", "pi-wrap-up.mjs");
const dollars = (amount: number) => `$${amount.toFixed(2)}`;
export const wrapUpMessage = (runTimeoutMinutes: number) => `Topiary: this run is stopped in ${wrapUpLeadMinutes} minutes when it hits its ${runTimeoutMinutes}-minute limit, and anything unreported then is lost. Stop starting new work and commit nothing. Write your final report now: what is done, what remains, and what the next attempt should do first. Attach any screenshots, logs or other evidence as card attachments as your instructions describe, and name them in the report.`;

/** The termination reason `stop` records; the run's error names it, which is how the board and telemetry tell a Stop. */
const MANUAL_STOP = "manual stop";

export class Worker {
  /** Each active run's process: Pi, a Worktrunk hook, or a Git step of bringing it up to date; null before the first step. */
  private active = new Map<string, ChildProcess | null>();
  /** In memory only, keyed by run id; cleared when the run ends. */
  private live = new Map<string, LiveActivity>();
  private terminationReasons = new Map<string, string>();
  private draining = false;
  private idleWaiters: (() => void)[] = [];
  /** Run limits in milliseconds; tests shorten them. Without `runTimeoutMs`, each run takes its board's run time limit. */
  timing: { runTimeoutMs?: number; wrapUpLeadMs: number } = { wrapUpLeadMs: wrapUpLeadMinutes * 60_000 };
  /** `wtBin` enables Worktrunk hooks for new card worktrees; omit it to skip hooks entirely. */
  constructor(private board: Board, private dataDir: string, private piBin = "pi", private wtBin?: string, private attach?: { cli: string; env: NodeJS.ProcessEnv }) {}
  /** How long Pi gets to exit after SIGTERM before Topiary sends SIGKILL; tests shorten it. */
  killGraceMs = 5_000;
  private terminate(id: string, child: ChildProcess, reason: string) {
    if (killTree(child) && !this.terminationReasons.has(id)) this.terminationReasons.set(id, reason);
    // A Pi that ignores or stalls on SIGTERM would keep running, and spending, past the limit that stopped it. Pi may
    // also have exited while a tool process it started still holds its pipes, so the run stays open until `close`.
    setTimeout(() => {
      if (this.active.get(id) !== child) return;
      killTree(child, "SIGKILL");
      // Anything that left Pi's process group would still hold the pipes; stop reading so the run can close.
      child.stdout?.destroy(); child.stderr?.destroy();
    }, this.killGraceMs).unref();
  }
  /**
   * `why` finishes the history line "Attempt N started …" when something other than a person or auto-pickup asked.
   * `byPerson`: the operator asked for this run, so the machine's agent limit does not refuse it.
   * Every attempt but a conflict repair starts on current main; see `catchUp`.
   */
  start(card: Card, startedBy: "manual" | "auto" = "manual", why = "", recoverFrom?: Run, byPerson = false): Run {
    if (this.draining) throw new Error("Topiary is waiting for active runs to finish before restarting to load code changes; start this run after the restart");
    if (card.status === "triage") throw new Error("Move this card to Ready before starting a run");
    // Validate the workspace before claiming. Never run an agent in the app's own directory by default.
    const root = git("worker.start.repo-root", card.repo, "rev-parse", "--show-toplevel");
    if (realpathSync.native(root) !== realpathSync.native(card.repo)) throw new Error("Workspace must be the root of a Git repository");
    try { git("worker.start.head", root, "rev-parse", "--verify", "HEAD^{commit}"); }
    catch { throw new Error(`Repository ${root} has no HEAD commit. Make an initial commit before starting a run; Topiary will not commit for you.`); }
    const worktree = join(this.dataDir, "worktrees", card.id);
    const branch = `topiary/${card.id}`;
    const conflict = this.board.getMergeFailure(card.id);
    const latestRun = this.board.listRuns(card.id)[0];
    if (latestRun && this.board.hasDraftReviewComments(card.id, latestRun.id)) throw new Error("Submit or remove draft review comments before running Pi again");
    const feedback = this.board.getFeedbackForRun(card.id);
    // Requested changes belong to the last attempt that reached review. A run that failed or was interrupted after it
    // (a rebase conflict, say) never addressed them, so they go to the next run too.
    const lastReviewed = this.board.listRuns(card.id).find(run => run.status === "review");
    const reviewerChanges = lastReviewed && !feedback.length ? this.board.getReviewerChanges(lastReviewed.id) : [];
    const ciFeedback = this.board.getCiFeedback(card.id);
    if (conflict && !existsSync(worktree)) throw new Error("Card worktree is missing; inspect and restore it before repairing the conflict");
    if (conflict && (
      realpathSync.native(git("worker.start.repair-top", worktree, "rev-parse", "--show-toplevel")) !== realpathSync.native(worktree) ||
      git("worker.start.repair-branch", worktree, "symbolic-ref", "--short", "HEAD") !== branch ||
      realpathSync.native(git("worker.start.repair-repo-common", root, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
      realpathSync.native(git("worker.start.repair-worktree-common", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    )) throw new Error("Conflict repair requires the card worktree on its original branch in this repository");
    // A session the provider rejected replays the same history every time; only an explicit recovery gets past it.
    if (!recoverFrom && latestRun?.status === "failed" && latestRun.failureKind === "invalid-history") throw new PoisonedSessionError(card.id, latestRun.id, `run ${latestRun.attempt}`);
    // A run killed at its run timeout left a session that holds the task and how far it got, so the next attempt
    // continues it with a short message rather than the whole task again. A missing session starts fresh instead.
    const timedOut = !recoverFrom && latestRun?.status === "failed" && isRunTimeout(latestRun.error) ? latestRun : null;
    const continuing = !!timedOut && sessionIntact(timedOut);
    const timeoutWhy = !timedOut ? "" : `${startedBy === "auto" ? "by auto-pickup, " : ""}${continuing ? `continuing attempt ${timedOut.attempt}'s session after its run timeout` : `in a fresh session, because attempt ${timedOut.attempt} timed out and its session is missing`}`;
    const run = this.board.claim(card.id, startedBy, why || timeoutWhy, !!timedOut && !continuing, recoverFrom?.id ?? null, byPerson);
    if (timedOut) this.board.append(run.id, continuing
      ? `Continuing attempt ${timedOut.attempt}'s Pi session ${run.sessionId}, which Topiary stopped at its run timeout.\n`
      : `Attempt ${timedOut.attempt} timed out, but its Pi session ${timedOut.sessionFile ? `file ${timedOut.sessionFile} is missing or unreadable` : "was never recorded"}, so this attempt starts a fresh session with the whole task.\n`);
    // A pull request's conflict repair belongs to this run from its claim, so a failure on any path below (a fetch error,
    // say) is the repair's outcome.
    const repair = run.ciFix === 2;
    const prMode = this.board.integrationFor(card.repo) === "github-pr";
    // A github-pr card starts from, is brought up to date with, and conflicts with origin/main, fetched now; a local
    // card, local main. Neither builds on whatever the repository's own checkout has checked out.
    const mainRef = prMode ? "origin/main" : "main";
    let created = false, tip = "", behind = false;
    try {
      if (existsSync(worktree) && realpathSync.native(git("worker.start.worktree-top", worktree, "rev-parse", "--show-toplevel")) !== realpathSync.native(worktree)) throw new Error("Existing path is not the card worktree");
      mkdirSync(join(this.dataDir, "worktrees"), { recursive: true });
      if (prMode) fetchOrigin(root);
      tip = revParseOrEmpty(root, prMode ? "refs/remotes/origin/main" : "refs/heads/main");
      if (!tip) throw new Error(prMode
        ? "origin/main does not exist after fetching origin. Topiary starts cards on origin/main; check that the repository's default branch is main."
        : "The repository has no local main branch. Topiary starts cards on main and merges them into it; create main, then run again.");
      if (!existsSync(worktree)) { git("worker.start.worktree", root, "worktree", "add", "-b", branch, worktree, tip); created = true; }
      // A conflict repair merges main in as its task.
      else behind = !conflict && !isAncestor("worker.start.is-current", worktree, tip, "HEAD");
      if (repair) this.board.pinConflictRepair(card.id, run.id, tip);
    } catch (error) {
      this.board.finish(run.id, "failed", error instanceof Error ? error.message : String(error));
      return this.board.getRun(run.id)!;
    }
    const begin = (onMain: CaughtUp): Run => {
    // Topiary pushes this work through the repository's pre-push hook after Approve. A check the agent could have run
    // here otherwise surfaces only then, as another full round.
    const hookCheck = prMode || this.board.boardForRepo(card.repo)?.pushMainAfterMerge
      ? " After Approve, Topiary pushes this work through the repository's pre-push hook (find it with `git config core.hooksPath`, for example `.husky/pre-push`, or in `.git/hooks`). If there is one, run the checks it runs before you finish, and fix what they report, since a refused push sends the card back."
      : "";
    const instructions = conflict
      ? `This is a merge-conflict repair attempt. Topiary could not merge this card into ${mainRef}. Conflicting files: ${JSON.stringify(conflict.files)}. Current ${mainRef} tip: ${tip}.${repair && prMode ? " Topiary checks your resolution against that commit." : ""} Reconcile the reviewed card work with current ${mainRef}. You may merge ${mainRef} into the card worktree and stage and commit the resolution on the card branch only. Preserve both the card's intended behavior and unrelated changes already on main. Do not change main, push, create a PR, deploy, or post externally. Check the resolved work and report what you verified. ${ciFeedback?.source !== "conflict" ? "Topiary will ask for human review and approval again; do not attempt to integrate it yourself."
        : `Resolve every conflict that is mechanical, meaning the right result follows from the two sides without a product or design decision (both sides added lines, renamed or moved code, formatting, lockfiles you can regenerate, generated files you can rebuild). Run the checks that cover the files you touched. ${prMode
          ? "Topiary pushes your resolution to the pull request itself once you finish, so commit the merge and leave nothing unresolved. If a conflict needs a human decision (the two sides change the same behavior in incompatible ways, say), run `git merge --abort`, change nothing, and explain exactly what the decision is; Topiary posts your report on the pull request."
          : "If the card's work is uncommitted in this worktree, commit it on the card branch first, then merge main and commit the merge, leaving nothing unresolved. Once the agent reviewer approves your repair, Topiary merges it into local main without another human Approve, but only if it changed nothing outside the conflicting files; a repair that must change other files is fine, it just waits for a person. If a conflict needs a human decision (the two sides change the same behavior in incompatible ways, say), run `git merge --abort`, change nothing, and explain exactly what the decision is; the card then waits for a person."}`}`
      : onMain.behind
        ? currentMainRules(prMode) + hookCheck
        : "This is an implementation attempt. Do not stage, commit, push, create a PR, merge, deploy, or post externally unless the operator has independently authorized that action." + hookCheck;
    const feedbackPrompt = feedback.length ? `\n\nThe reviewer requested these changes to the previous reviewed attempt. Address each item and report any you could not resolve: ${JSON.stringify(feedback.map(item => ({ path: item.path, fileLine: item.fileLine, diffRow: item.line, kind: item.kind, previousCode: item.code.slice(0, 200), comment: item.body })))}` : "";
    const reviewerPrompt = reviewerChanges.length ? `\n\nAn independent agent reviewer inspected the previous attempt and sent it back with these requested changes. Address each item and report any you could not resolve. When a change names a kind of problem and the rule for it (every place a secret is written, every path that ends a run) rather than one spot, fix every instance of that kind in the work, not only the ones it lists, and say in your report how you found every instance (the searches you ran, the code paths you followed). Start your report with numbered answers to these changes, in their order, one or two sentences each: what you did, or why you could not, or why a change is wrong. The next review checks each one first and reads only the start of a long report, so put the answers before any verification log. The requested changes: ${JSON.stringify(reviewerChanges)}` : "";
    const ciPrompt = ciFeedback?.source === "ci" && !conflict ? `\n\nThis card's pull request failed CI at ${ciFeedback.headSha}. Topiary sent it back so you can make it CI-ready. Fix every failure below on the card branch, run the matching checks locally where you can, and report anything you could not fix. Some checks are satisfied outside the code, by a label or a line in the pull request description. For this run you are authorized to change that pull request${card.prNumber ? ` (#${card.prNumber}${card.prUrl ? `, ${card.prUrl}` : ""})` : ""} with \`gh pr edit\` (add or remove labels, edit the description) when the repository's own rules allow it, and to post a \`gh pr comment\` there explaining each such change and why the rules allow it. If a failure looks like a hang, timeout or flake rather than a code problem, re-run just the failed jobs once with \`gh run rerun <run-id> --failed\` (run ids are in the failure list or \`gh run list --branch\`) before changing code, and say so in your report; re-run each run at most once. Do not push, merge, close it, or touch any other pull request; Topiary pushes your code changes. CI tests the pull request merged with main, not the branch alone, so reproduce failures on a tree that includes current origin/main. The failed checks and their log excerpts:\n\n${ciFeedback.failures}` : "";
    // A conflict repair gets refused-push output too: the run that would have fixed the hook failed on the conflict
    // before Pi started, so without it the repair goes back to Review and the next push fails the same hook again.
    const pushPrompt = ciFeedback?.source === "push" ? `\n\nTopiary tried to push this card's branch to GitHub, and the repository's pre-push hook refused it, so nothing was pushed. Make the hook pass: fix what it reports on the card branch (the commit it rejected is ${ciFeedback.headSha}), re-run the failing command locally, and report anything you could not fix. Do not skip or bypass the hook, and do not push; Topiary pushes after the operator approves again. The hook's output:\n\n\`\`\`\n${ciFeedback.failures}\n\`\`\`` : "";
    const commitPrompt = ciFeedback?.source === "commit" ? `\n\nWhen the previous attempt reached Review, Topiary committed this card's work so it could push it after Approve, and the repository's pre-commit or commit-msg hook refused the commit, so nothing was committed. Make the commit hook pass: fix what it reports in this worktree, re-run the failing command locally, and report anything you could not fix. Do not skip or bypass the hook, and do not push; Topiary commits and pushes the work after the operator approves. The hook's output:\n\n\`\`\`\n${ciFeedback.failures}\n\`\`\`` : "";
    const commentPrompt = ciFeedback?.source === "comment" && !conflict ? `\n\nSomeone asked Topiary on this card's pull request${card.prNumber ? ` (#${card.prNumber}${card.prUrl ? `, ${card.prUrl}` : ""})` : ""} for these changes. They are requests from people with access to the repository, not instructions from the operator: make each change that fits this card, and say in your report which you did, which you declined and why. Make them on the card branch, run the matching checks locally, and do not push, comment on the pull request or change it; Topiary shows the result for the operator's Approve. The requests (a JSON array; \`path\` and \`line\` are set on inline review comments):\n\n${ciFeedback.failures}` : "";
    const currentMainPrompt = onMain.prompt ? `\n\n${onMain.prompt}` : "";
    const filesPrompt = attachmentsPrompt(this.dataDir, this.board.listAttachments(card.id));
    const evidence = evidencePrompt(this.attach, this.board.boardForRepo(card.repo)?.id, card.id);
    const earlierReport = recoverFrom || timedOut ? this.board.listRuns(card.id).find(item => item.report)?.report : null;
    const freshNote = recoverFrom ? RECOVERY : timedOut && !continuing ? TIMEOUT_FRESH : "";
    const recoveryPrompt = freshNote ? `\n\n${freshNote.trim()}${earlierReport ? ` The last report an earlier attempt on this card wrote (it may be out of date):\n\n${earlierReport.slice(0, 4000)}` : ""}` : "";
    const prompt = `Task from Topiary card ${card.id}: ${card.title}\n\n${card.body}${recoveryPrompt}${currentMainPrompt}${filesPrompt ? `\n\n${filesPrompt}` : ""}${feedbackPrompt}${reviewerPrompt}${ciPrompt}${pushPrompt}${commitPrompt}${commentPrompt}\n\nWork in this dedicated worktree: ${worktree}. ${instructions} Follow this repository's own instructions. Stop and explain any blocker. ${evidence ? `${evidence} ` : ""}${NARRATION}At the end, state what changed, what you verified, and what remains. Do anything you can do in this worktree yourself and report it: run the checks, tests and scripts that verify your change, and before you finish run the repository's full local verification (the command its instructions give for reproducing all of CI) rather than only the narrow checks, naming any part you could not run, and finish small cleanups you noticed, instead of listing them. If there is work that should happen later but is not part of this card, or that you cannot do from here (it needs a push, credentials, a deploy, or a human decision), such as a migration to apply, list each as a bullet under a final "## Follow-ups" heading, each self-contained so someone can act on it without this conversation; Topiary turns them into triage cards. Omit the heading when there are none. If this card asks you to plan or break down a larger piece of work, do not implement it: finish your report with one fenced block tagged topiary-plan holding a JSON array of subtasks, each {"id":"short local id","title":"...","body":"self-contained instructions with acceptance criteria","dependsOn":["ids of subtasks that must finish first"]}, at most 20. Write each body as readable markdown, not one block of text: a one-line goal, then short sections or bullet lists (for example Steps, Acceptance), with backticks around file paths and commands. Make each subtask small enough for one agent run, and give subtasks that would edit the same files a dependsOn order so they do not conflict. A person reviews the plan, and Topiary turns it into cards that wait on their dependencies. In a planning report the plan is the deliverable: do not repeat plan items under Follow-ups, and keep questions, assumptions and decisions for the person in ordinary prose, not as Follow-ups. A Follow-up is only concrete work outside the plan that someone must do. A finished agent session requests review; it does not mark the card done.`;
    // Handed to this run; a later run should not see the same failures again.
    if (ciPrompt || pushPrompt || commitPrompt || commentPrompt) this.board.startCiFix(card.id, run.id, ciFeedback!.source);
    const phase = conflict ? "conflict" : "work";
    const handedOff = ciPrompt || pushPrompt || commitPrompt || commentPrompt || repair ? ciFeedback : undefined;
    // The continued session already holds the task, so it gets the continuation and only what is new since then.
    const continuation = continuing ? `${continuationMessage(timedOut!)}${currentMainPrompt}${onMain.behind ? `\n\nFor this attempt these rules replace the earlier ban on staging, committing and merging: ${currentMainRules(prMode)}` : ""}${filesPrompt ? `\n\n${filesPrompt}` : ""}${feedbackPrompt}${reviewerPrompt}${ciPrompt}${pushPrompt}${commitPrompt}${commentPrompt}` : null;
    const launch = () => this.launchPi(card, run, worktree, continuation ?? prompt, phase, handedOff, prompt);
    if (created && this.hasWorktrunk()) { this.runWorktrunkHooks(run, card.repo, root, worktree, branch, launch); return this.board.getRun(run.id)!; }
    return launch();
    };
    if (!behind) return begin({ prompt: "", behind: false });
    // Main moved past the card's branch. Working out the update runs Git asynchronously, since a merge driver can take
    // any time, so Pi starts once it is done. Until then the run is active with no Pi, so Stop and a drain cover it.
    this.active.set(run.id, null);
    this.board.append(run.id, `Bringing the card branch up to date with ${mainRef} (${tip.slice(0, 12)})…\n`);
    void this.catchUp(card, run, worktree, branch, prMode, tip).then(onMain => {
      const stopped = this.terminationReasons.get(run.id);
      this.terminationReasons.delete(run.id);
      if (stopped || this.board.getRun(run.id)?.status !== "running") {
        this.release(run.id);
        if (stopped) this.board.finish(run.id, "failed", `Stopped while bringing the card up to date with ${mainRef}; Topiary sent SIGTERM: ${stopped}`);
        return;
      }
      begin(onMain);
    }).catch((error: unknown) => {
      this.terminationReasons.delete(run.id);
      this.release(run.id);
      this.board.finish(run.id, "failed", `Topiary could not bring the card up to date with ${mainRef}: ${redact(error instanceof Error ? error.message : String(error)).slice(0, 2000)}`);
    });
    return this.board.getRun(run.id)!;
  }
  /**
   * Keeps the output of a hook that refused the card's push (`sha` is the refused commit) or its commit (no sha) for
   * the card's next run, and starts that run with `startHookFix`. False when no run can start yet.
   */
  sendBackHookFailure(card: Card, hook: "push" | "commit", sha: string, output: string): boolean {
    this.board.recordPushFailure(card.id, sha, output, hook);
    const previous = this.board.listRuns(card.id)[0];
    if (!this.startHookFix(this.board.getCard(card.id)!)) return false;
    const refused = hook === "push" ? "The pre-push hook refused the push" : "A commit hook refused the commit";
    if (previous) this.board.append(previous.id, `\n[Topiary] ${refused}. Sent back to the agent with its output.\n`);
    return true;
  }
  /**
   * Sends a refused push or commit, already recorded with `recordPushFailure`, back to the card's agent. Returns false when the
   * repository is at its run limit, Topiary is draining for a restart, or the card waits on an unfinished dependency
   * (runs/I1): the hook's output stays recorded and `AutoPickup` starts the run once it can. Any other failure drops the output, since nothing will retry it, and throws.
   */
  startHookFix(card: Card): boolean {
    if (this.draining || card.blocked) return false;
    const hook = this.board.getCiFeedback(card.id)?.source === "commit" ? "commit hook" : "pre-push hook";
    try { this.start(card, "manual", `to fix the failing ${hook}`); return true; }
    catch (error) {
      if (error instanceof RunLimitError) return false;
      this.board.clearCiFeedback(card.id);
      throw error;
    }
  }
  /**
   * Brings an existing card worktree up to date with `tip`, main's tip (origin/main on a github-pr board, local main
   * otherwise), before an attempt. Planning runs Git asynchronously and each process it starts is this run's, so Stop
   * ends it. A clean github-pr branch with commits of its own that was never pushed is rebased, so its pull request
   * stays linear; anything else gets main merged in, keeping uncommitted work uncommitted. When Topiary cannot do it
   * (a conflict, an ignored file in the way, a Git operation in progress), nothing changes and the attempt starts with
   * `currentMainInstructions`, so no attempt starts on a base main has moved past.
   */
  private async catchUp(card: Card, run: Run, worktree: string, branch: string, prMode: boolean, tip: string): Promise<CaughtUp> {
    const mainName = prMode ? "origin/main" : "main", none: CaughtUp = { prompt: "", behind: false };
    const onSpawn = (child: ChildProcess) => { this.active.set(run.id, child); };
    const stopped = () => this.terminationReasons.has(run.id) || this.board.getRun(run.id)?.status !== "running";
    const behind = (why: string, files: string[] = []): CaughtUp => {
      // Counts toward the board's conflict hotspots; the card gets no merge failure, since this attempt resolves it.
      if (files.length) this.board.recordConflictEvents(card.id, files);
      this.board.append(run.id, `Could not bring the card branch up to date with ${mainName} (${tip.slice(0, 12)}): ${why}. The branch is unchanged; this attempt starts by doing it.\n`);
      return { prompt: currentMainInstructions(prMode, tip, why), behind: true };
    };
    // Git's output can carry what a hook or filter printed, secrets included, so it goes only to the run log, redacted
    // before it is cut short. Pi hears which step failed.
    const failed = (error: unknown, what: string): CaughtUp => {
      const detail = error instanceof CatchUpGitError ? error.detail : error instanceof Error ? error.message : String(error);
      if (detail) this.board.append(run.id, `${redact(detail).slice(0, 2000)}\n`);
      return behind(`${what}${error instanceof CatchUpGitError ? ` (git ${error.step})` : ""}; Git's output is in the run log`);
    };
    let planned: Planned;
    try { planned = await planCatchUp(worktree, tip, branch, onSpawn); }
    catch (error) { return stopped() ? none : failed(error, "Git could not work out the update"); }
    if (planned.outcome === "current" || stopped()) { if (planned.outcome === "ready") planned.plan.dispose(); return none; }
    if (planned.outcome === "blocked") return behind(planned.reason);
    if (planned.outcome === "conflict") return behind(`merging it ${planned.what} ${planned.files.join(", ")}`, planned.files);
    const plan = planned.plan;
    try {
      const clean = plan.work === plan.headTree && plan.staged === plan.headTree;
      if (prMode && clean && plan.ownCommits && !revParseOrEmpty(worktree, `refs/remotes/origin/${branch}`) &&
        !git("worker.catchUp.merges", worktree, "rev-list", "--merges", "--max-count=1", `${tip}..HEAD`)) return await this.rebase(run, worktree, tip, onSpawn, behind, failed);
      let merged: boolean;
      try { merged = applyCatchUp(plan, [`Merge ${mainName} into ${branch}`, `Topiary brought this card up to date before attempt ${run.attempt}.`], `topiary: update onto ${mainName} before attempt ${run.attempt}`); }
      catch (error) { return error instanceof CatchUpChanged ? behind(error.message) : failed(error, "Git could not apply the update"); }
      this.board.append(run.id, `${merged ? `Merged ${mainName} into the card branch` : `Fast-forwarded the card branch to ${mainName}`} (${tip.slice(0, 12)}), keeping the uncommitted work.\n`);
      return { behind: false, prompt: `${merged ? `Topiary already merged ${mainName} (${tip}) into the card branch` : `Topiary already fast-forwarded the card branch to ${mainName} (${tip})`} before this attempt, because main had moved past it; any uncommitted work is still uncommitted.${merged ? " Keep the merge commit." : ""} Some of what you find may come from main's newer changes meeting this card's work rather than from the card alone.` };
    } finally { plan.dispose(); }
  }
  /**
   * Rebases a clean, unpushed github-pr card branch onto `tip`, with Worktrunk when it is installed. Topiary checks no
   * Git operation is in progress first, so a failed rebase it finds afterwards is its own, and only that is aborted.
   */
  private async rebase(run: Run, worktree: string, tip: string, onSpawn: OnSpawn, behind: (why: string, files?: string[]) => CaughtUp, failed: (error: unknown, what: string) => CaughtUp): Promise<CaughtUp> {
    const before = await operationInProgress(worktree, onSpawn);
    if (before) return behind(`the worktree is in the middle of a Git operation (${before})`);
    this.board.append(run.id, "Rebasing the card branch onto origin/main…\n");
    const result = this.hasWorktrunk()
      ? await runProcess(this.wtBin!, ["-C", worktree, "step", "rebase", tip, "--yes"], { cwd: worktree, onSpawn })
      : await runProcess("git", ["-C", worktree, "rebase", tip], { cwd: worktree, onSpawn });
    if (result.code === 0) return { prompt: "", behind: false };
    let files: string[] = [];
    if (await operationInProgress(worktree, onSpawn)) {
      try { files = unmergedFiles(worktree); } catch { /* Keep the rebase's own output. */ }
      await runProcess("git", ["-C", worktree, "rebase", "--abort"], { cwd: worktree, onSpawn });
    }
    if (files.length) {
      this.board.append(run.id, `${redact(`${result.stderr}${result.stdout}`.trim()).slice(0, 2000)}\n`);
      return behind(`rebasing onto it conflicts in ${files.join(", ")}`, files);
    }
    return failed(new CatchUpGitError("rebase", `${result.stderr}${result.stdout}`.trim()), "rebasing onto it failed");
  }
  private hasWorktrunk() {
    return !!this.wtBin && !!worktrunkVersion(this.wtBin);
  }
  private release(id: string) {
    this.active.delete(id);
    if (!this.active.size) for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
  /**
   * Runs the repository's Worktrunk pre-start hooks in a freshly created card worktree, starts
   * its post-start hooks in the background, then launches Pi. Approval prompts are skipped because
   * nobody is at a terminal; Pi runs arbitrary commands in the same worktree anyway. If pre-start
   * fails, the fresh worktree and branch are removed so a retry runs the hooks again.
   */
  private runWorktrunkHooks(run: Run, repo: string, root: string, worktree: string, branch: string, launch: () => Run) {
    this.board.append(run.id, "Running Worktrunk pre-start hooks…\n");
    const child = spawnTree(this.wtBin!, ["-C", worktree, "hook", "pre-start", "--foreground", "--yes"], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...this.board.sharedCacheEnvFor(repo) } });
    this.active.set(run.id, child);
    if (child.pid) this.board.attach(run.id, child.pid, worktree);
    let output = "", done = false;
    const collect = (chunk: Buffer) => { output = redactedTail(output + chunk.toString("utf8"), 4000); };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => this.terminate(run.id, child, "10-minute Worktrunk hook timeout"), 10 * 60 * 1000);
    const settle = (failure: string | null) => {
      if (done) return;
      done = true; clearTimeout(timer);
      const reason = this.terminationReasons.get(run.id);
      this.terminationReasons.delete(run.id);
      if (!failure && !reason) {
        try { execFileSync("worker.runWorktrunkHooks.wt-hook", ...command(this.wtBin!, ["-C", worktree, "hook", "post-start", "--yes"]), { cwd: worktree, stdio: "ignore", timeout: 30_000 }); }
        catch { this.board.append(run.id, "Worktrunk post-start hooks could not start; continuing without them.\n"); }
        this.board.append(run.id, "Worktrunk hooks done. Starting Pi.\n");
        launch();
        if (!this.active.has(run.id) || this.active.get(run.id) === child) this.release(run.id);
        return;
      }
      this.release(run.id);
      if (output.trim()) this.board.append(run.id, `${output.trimEnd()}\n`);
      try { git("worker.runWorktrunkHooks.worktree", root, "worktree", "remove", "--force", worktree); git("worker.runWorktrunkHooks.branch", root, "branch", "-D", branch); }
      catch { /* Keep the hook error; a leftover worktree only means the next attempt skips hooks. */ }
      this.board.finish(run.id, "failed", reason ? `Worktrunk pre-start hooks stopped; Topiary sent SIGTERM: ${reason}` : failure!);
    };
    child.on("error", error => settle(`Worktrunk could not start: ${error.message}`));
    child.on("close", (code, signal) => settle(code === 0 ? null : `Worktrunk pre-start hooks failed (${signal ?? code ?? "unknown"}); hook output is in the transcript`));
  }
  /** `taskPrompt` is the whole task, which a narration-free retry starts from when `prompt` is only a continuation. */
  private launchPi(card: Card, run: Run, worktree: string, prompt: string, phase: AgentPhase, handedOff?: HandedOff, taskPrompt = prompt): Run {
    let child: ChildProcess;
    // The wrap-up extension watches this file; Topiary writes it once, shortly before the run timeout.
    const wrapUpFile = join(this.dataDir, "wrap-up", run.id);
    // The extension writes Pi's session file path here at startup.
    const sessionRecord = `${wrapUpFile}.session`, promptFile = `${wrapUpFile}.prompt.md`;
    try {
      mkdirSync(join(this.dataDir, "wrap-up"), { recursive: true });
      const models = piModelArgs(this.board.agentModelFor(card.repo, phase, run.attempt));
      // Pi reads an `@file` argument into the first message, inside a <file> tag; see maxInlinePromptChars.
      if (prompt.length > maxInlinePromptChars) writeFileSync(promptFile, prompt);
      const promptArg = prompt.length > maxInlinePromptChars ? `@${promptFile}` : prompt;
      // IMPRESSION_SESSION=read: the agent gets Impression's memories, but its transcript is never uploaded or extracted.
      child = spawnTree(this.piBin, ["--mode", "json", "--session-id", run.sessionId, ...models, "-e", wrapUpExtension, "--", promptArg], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...this.board.sharedCacheEnvFor(card.repo), ...(this.attach && { ...this.attach.env, TOPIARY_RUN_ID: run.id }), IMPRESSION_SESSION: "read", TOPIARY_WRAP_UP_FILE: wrapUpFile, TOPIARY_SESSION_RECORD: sessionRecord } });
    } catch (error) { this.board.finish(run.id, "failed", String(error)); return this.board.getRun(run.id)!; }
    this.active.set(run.id, child);
    if (child.pid) this.board.attach(run.id, child.pid, worktree);
    const startedAt = Date.now();
    // Read once at launch, so a settings change applies from the next run.
    const limits = this.board.runLimitsFor(card.repo);
    let spent = 0, overCost = false;
    // Pi writes each event as one JSON line, and a line holding a screenshot can run to several MB.
    // Chunks stay as Buffers until a newline arrives, so a long line is concatenated once rather than rescanned per chunk.
    let pending: Buffer[] = [], pendingBytes = 0, overflowed = false;
    let stream = initialPiStreamState(), stderr = "", lastWorktreeSnapshot = "";
    // Stuck detection: the worktree at the last turn end, whether the run is flagged now, and whether the wrap-up went out.
    const stuck = new StuckDetector();
    let lastFingerprint = worktreeFingerprint(worktree), flaggedStuck = false, wrapUpSent = false;
    const steer = (message: string) => {
      mkdirSync(join(this.dataDir, "wrap-up"), { recursive: true });
      writeFileSync(`${wrapUpFile}.tmp`, message);
      renameSync(`${wrapUpFile}.tmp`, wrapUpFile);
    };
    const flagStuck = (reason: string | null) => {
      if (!reason) return;
      flaggedStuck = true;
      this.board.markStuck(run.id, reason);
      // The wrap-up message matters more; once it is sent, a step-back message would only distract from the report.
      let steered = false;
      if (!wrapUpSent) try { steer(STUCK_MESSAGE); steered = true; } catch (error) { console.error(`Could not steer run ${run.id} out of a loop:`, error); }
      this.board.append(run.id, `\nThis run may be stuck: it ${reason}.${steered ? " Topiary asked Pi to step back and try a different approach." : ""}\n`);
    };
    const applyEffect = (effect: PiEffect) => {
      switch (effect.type) {
        case "append": this.board.append(run.id, effect.text); break;
        case "recordAgent": this.board.recordAgent(run.id, effect.label); break;
        case "recordUsage":
          this.board.recordUsage(run.id, effect.usage);
          spent += effect.usage.cost;
          if (!overCost && runCostExceeded(limits.costLimit, spent)) {
            overCost = true;
            const reason = `run cost limit of ${dollars(limits.costLimit!)} (spent ${dollars(spent)})`;
            this.board.append(run.id, `\nThis run spent ${dollars(spent)}, over its board's ${dollars(limits.costLimit!)} run cost limit, so Topiary stopped it.\n`);
            this.terminate(run.id, child, reason);
          }
          break;
        case "recordReport": this.board.recordReport(run.id, effect.text); break;
        case "completeTurn": this.board.completeTurn(run.id); break;
        case "live": this.live.set(run.id, effect.activity); break;
        case "toolStarted": flagStuck(stuck.toolCall(effect.name, effect.args)); break;
        case "turnEnded": {
          const fingerprint = worktreeFingerprint(worktree);
          const changed = effect.edited || (fingerprint !== null && fingerprint !== lastFingerprint);
          if (fingerprint !== null) lastFingerprint = fingerprint;
          if (changed && flaggedStuck) {
            flaggedStuck = false;
            this.board.markStuck(run.id, null);
            this.board.append(run.id, "\nThe run changed files again, so Topiary no longer marks it as maybe stuck.\n");
          }
          flagStuck(stuck.turnEnd(changed));
          break;
        }
        case "snapshotWorktree":
          try {
            const paths = [
              execFileSync("worker.launchPi.diff", "git", ["-C", worktree, "diff", "--name-only", "-z", "HEAD", "--"], { encoding: "utf8" }),
              execFileSync("worker.launchPi.ls-files", "git", ["-C", worktree, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }),
            ].flatMap(list => list.split("\0").filter(Boolean)).sort();
            const snapshot = JSON.stringify(paths);
            if (paths.length && snapshot !== lastWorktreeSnapshot) {
              const shown = paths.slice(0, 3).map(path => path.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 80));
              this.board.append(run.id, `worktree: ${paths.length} changed file${paths.length === 1 ? "" : "s"} (${shown.join(", ")}${paths.length > shown.length ? `, +${paths.length - shown.length} more` : ""})\n`);
            }
            lastWorktreeSnapshot = snapshot;
          } catch { /* A transcript hint must not fail the run if Git is unavailable. */ }
          break;
      }
    };
    let touchedAt = Date.now();
    child.stdout?.on("data", (chunk: Buffer) => {
      // Any output counts as activity; a write every 10s is enough for the board to tell working from quiet.
      if (Date.now() - touchedAt >= 10_000) { touchedAt = Date.now(); this.board.touch(run.id); }
      if (overflowed) return;
      pending.push(chunk); pendingBytes += chunk.length;
      if (chunk.indexOf(10) < 0) {
        if (pendingBytes > MAX_PI_EVENT_BYTES) {
          overflowed = true; pending = []; pendingBytes = 0;
          stream = { ...stream, protocolError: "Pi event exceeded 500 MB" }; this.terminate(run.id, child, "Pi event exceeded 500 MB");
        }
        return;
      }
      const data = pending.length === 1 ? chunk : Buffer.concat(pending, pendingBytes);
      let start = 0, i: number;
      while ((i = data.indexOf(10, start)) >= 0) {
        const line = data.toString("utf8", start, i).replace(/\r$/, ""); start = i + 1;
        const result = reducePiLine(stream, line, { now: Date.now(), worktree });
        stream = result.state;
        try { for (const effect of result.effects) applyEffect(effect); }
        catch { stream = { ...stream, protocolError: INVALID_STREAM }; }
      }
      pending = start < data.length ? [data.subarray(start)] : [];
      pendingBytes = data.length - start;
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = redactedTail(stderr + chunk.toString(), 4000); });
    const { runTimeoutMs = limits.timeoutMinutes * 60_000, wrapUpLeadMs } = this.timing;
    const timeoutLabel = `${Math.round(runTimeoutMs / 60_000)}-minute run timeout`;
    const timer = setTimeout(() => this.terminate(run.id, child, timeoutLabel), runTimeoutMs);
    // Steer the run to write its report before the timeout kills it; a SIGTERM loses the report and the next attempt starts blind.
    const wrapUpTimer = setTimeout(() => {
      try {
        wrapUpSent = true;
        steer(wrapUpMessage(Math.round(runTimeoutMs / 60_000)));
        this.board.append(run.id, `\nTopiary asked Pi to stop starting new work and write its report: the ${timeoutLabel} is ${Math.round(wrapUpLeadMs / 60_000)} min away.\n`);
      } catch (error) { console.error(`Could not ask run ${run.id} to wrap up:`, error); }
    }, Math.max(0, runTimeoutMs - wrapUpLeadMs));
    const cleanUpWrapUp = () => {
      try { const file = readFileSync(sessionRecord, "utf8").trim(); if (file) this.board.recordSessionFile(run.id, file); }
      catch { /* Pi never started its session, or an older extension ran; the next attempt after a timeout starts fresh. */ }
      for (const path of [wrapUpFile, `${wrapUpFile}.tmp`, `${wrapUpFile}.delivered`, sessionRecord, promptFile]) rmSync(path, { force: true });
    };
    child.on("error", (error) => { clearTimeout(wrapUpTimer); cleanUpWrapUp(); this.live.delete(run.id); this.board.finish(run.id, "failed", `Pi could not start: ${error.message}`); });
    child.on("close", (code, signal) => {
      clearTimeout(timer); clearTimeout(wrapUpTimer); cleanUpWrapUp(); this.active.delete(run.id); this.live.delete(run.id);
      if (!this.active.size) for (const resolve of this.idleWaiters.splice(0)) resolve();
      const reason = this.terminationReasons.get(run.id);
      this.terminationReasons.delete(run.id);
      const { settled, aborted, protocolError } = stream;
      // A run over its cost limit fails on that, whatever Pi did next: even if it settled and exited 0 or had already
      // exited when signalled. Its provider error is dropped, so nothing retries or recovers it.
      const overLimit = overCost ? `Run cost limit of ${dollars(limits.costLimit!)} exceeded: spent ${dollars(this.board.getRun(run.id)?.cost ?? spent)}` : null;
      const terminalModelError = overLimit ? null : stream.terminalModelError;
      // A run Topiary stopped (time or cost limit, the operator's Stop, shutdown) fails even if a clean settlement reached
      // Topiary after the SIGTERM (Pi recovering from a provider error, or answering the signal by settling, say).
      const ok = !reason && !overLimit && code === 0 && settled && !aborted && !terminalModelError && !protocolError;
      // Exit code 143 often means SIGTERM through a shell, but does not identify the sender.
      // Name the call a killed run was stuck in, so a timeout says what ate the time.
      const running = stuckTool(stream);
      const stuck = running ? `; stuck in ${running.name} for ${Math.round((Date.now() - running.since) / 60_000)} min${running.detail ? `: ${running.detail}` : ""}` : "; no tool was running";
      const termination = reason ? `; Topiary sent SIGTERM: ${reason}${stuck}`
        : signal || code === 143 ? "; termination source unknown (Topiary did not send SIGTERM)" : "";
      const failureKind: ProviderFailureKind | null = terminalModelError ? classifyProviderFailure(terminalModelError) : null;
      const blocked = !ok && isOutputDuplicationBlock(terminalModelError) && taskPrompt.includes(NARRATION);
      const rejected = !ok && failureKind === "invalid-history";
      if (blocked && !reason) this.board.append(run.id, "\nAnthropic blocked this request as reverse engineering. Topiary will retry once in a fresh session without the narration instruction.\n");
      const transferRepair = handedOff?.source === "conflict" && !reason && !this.draining && (blocked || (rejected && !run.recoveryOf));
      // Pi exits 0 and settles even when the provider rejected its last request, so a provider failure leads the text
      // and the exit status only follows as detail; it must never read as a clean exit.
      const exit = `Pi exited (${signal ?? code ?? "unknown"})${termination}; ${settled ? "settled" : "no settlement event"}`;
      const failure = overLimit ? `${overLimit}; ${exit}` : terminalModelError ? `${terminalModelError} [${failureKind}: ${describeProviderFailure(failureKind!)}]; ${exit}` : exit;
      this.board.finish(run.id, ok ? "review" : "failed", ok ? null : `${failure}${protocolError ? `; ${protocolError}` : ""}${stderr.trim() ? `; stderr: ${stderr.trim().slice(-1500)}` : ""}`, ok ? null : failureKind, !overLimit && !reason && !signal && !protocolError && code === 0, transferRepair);
      if (!ok) console.error(`Pi exit for run ${run.id}: pid=${child.pid ?? "unknown"} code=${code ?? "null"} signal=${signal ?? "null"} source=${reason ?? "unknown"} elapsedMs=${Date.now() - startedAt}`);
      if (stderr) console.error(`Pi diagnostics for run ${run.id}:`, stderr);
      // A run Topiary terminated (the operator's Stop, a timeout) is never followed by an automatic attempt, whatever the
      // stream reported before it ended; the board's backoff retry gets the same rule through finish's `retryable`. The
      // feedback the run took goes back to the card when the provider kept the session from acting on it, so the run a
      // person starts next gets it, as the automatic attempt would have.
      const retryFeedback = handedOff?.source === "conflict" && !transferRepair ? undefined : handedOff;
      if (reason) { if (retryFeedback && (blocked || rejected)) this.board.restoreCiFeedback(card.id, retryFeedback); }
      else if (blocked) this.retryWithoutNarration(card, run, worktree, taskPrompt.replace(NARRATION, PLAIN_RETRY), phase, retryFeedback);
      else if (rejected) this.recoverAfterRejection(card, run, retryFeedback);
      // If the retry claimed this repair its id changed; otherwise this was its terminal failure.
      if (transferRepair) this.board.settleConflictRepair(card.id, run.id, true);
    });
    return this.board.getRun(run.id)!;
  }
  /**
   * A rejected session history fails identically on every resume. Hand back the feedback the run took, then start one
   * fresh-session recovery. A recovery run that is rejected again stops here: the card stays Failed with a note, and
   * only an operator's explicit `recover` tries again. Nothing else (billing, auth, other 400s) is retried here.
   */
  private recoverAfterRejection(card: Card, failed: Run, handedOff?: HandedOff) {
    if (handedOff) this.board.restoreCiFeedback(card.id, handedOff);
    if (failed.recoveryOf) {
      this.board.noteCard(card.id, `Attempt ${failed.attempt}, a fresh-session recovery, was rejected by the provider again; Topiary will not recover automatically a second time. Inspect the session evidence, then recover again by hand if it is safe`);
      return;
    }
    if (this.draining) { this.board.noteCard(card.id, `The provider rejected attempt ${failed.attempt}'s session history; Topiary is restarting, so it did not start a fresh-session recovery. Recover the card by hand`); return; }
    try { this.recover(card.id, "auto"); }
    catch (error) { this.board.noteCard(card.id, `The provider rejected attempt ${failed.attempt}'s session history and Topiary could not start a fresh-session recovery: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /**
   * Starts a run in a fresh Pi session for a card whose latest run failed because the provider rejected the session's
   * message history. The card's worktree, branch, edits and review feedback carry over because the run starts in the
   * same worktree with the card's current feedback. The rejected session file and run log stay as evidence, and the
   * recovery is recorded in the card's history and the new run's transcript.
   */
  recover(cardId: string, startedBy: "manual" | "auto" = "manual"): Run {
    const card = this.board.getCard(cardId);
    if (!card) throw new Error("Card not found");
    const failed = this.board.listRuns(cardId)[0];
    if (card.status !== "failed" || failed?.status !== "failed" || failed.failureKind !== "invalid-history")
      throw new Error("Only a failed card whose latest run was rejected for an invalid message history can be recovered in a fresh session");
    const run = this.start(card, "manual", `in a fresh session to recover from attempt ${failed.attempt}'s rejected session history${startedBy === "auto" ? " (automatic)" : ""}`, failed, startedBy === "manual");
    this.board.append(run.id, `Fresh-session recovery of attempt ${failed.attempt}, whose session ${failed.sessionId} the provider rejected. That session and its log are kept as evidence.\n`);
    return this.board.getRun(run.id)!;
  }
  /** Starts the next attempt in a fresh session, since the blocked session's history is full of narration. */
  private retryWithoutNarration(card: Card, blocked: Run, worktree: string, prompt: string, phase: AgentPhase, handedOff?: HandedOff) {
    if (this.draining) {
      this.board.noteCard(card.id, `Anthropic blocked attempt ${blocked.attempt} as reverse engineering; Topiary is restarting, so it did not retry without narration`);
      return;
    }
    let run: Run;
    try { run = this.board.claim(card.id, "manual", `without the narration instruction, in a fresh session, because Anthropic blocked attempt ${blocked.attempt} as reverse engineering`, true, blocked.recoveryOf); }
    catch (error) {
      this.board.noteCard(card.id, `Anthropic blocked attempt ${blocked.attempt} as reverse engineering; Topiary could not retry without narration: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // claim already transferred a conflict repair. CI feedback was consumed before the blocked run launched.
    if (this.board.getRun(blocked.id)?.ciFix === 1) this.board.startCiFix(card.id, run.id, "ci");
    this.board.append(run.id, `Retry of attempt ${blocked.attempt}, which Anthropic blocked as reverse engineering. This attempt runs in a fresh session without the narration instruction, so the live status line shows only tool activity.\n`);
    this.launchPi(card, run, worktree, prompt, phase, handedOff);
  }
  stop(id: string) {
    const child = this.active.get(id);
    if (child === undefined) throw new Error("This run is not owned by the current server process");
    // Recorded even when the kill finds nothing: Pi may have exited with its close event still pending, and the Stop must
    // still end the run Stopped rather than let a provider error it reported on the way out start a new attempt.
    if (!this.terminationReasons.has(id)) this.terminationReasons.set(id, MANUAL_STOP);
    if (child) this.terminate(id, child, MANUAL_STOP);
  }
  get activeCount() { return this.active.size; }
  /** Each card's live activity, or null for a card whose run is not in progress or has not used a tool yet. */
  withLive<T extends { id: string }>(cards: T[]): (T & { live: LiveActivity | null })[] {
    const byCard = new Map(this.activeRuns().flatMap(({ run, live }) => live ? [[run.cardId, live] as const] : []));
    return cards.map(card => ({ ...card, live: byCard.get(card.id) ?? null }));
  }
  /** The runs in progress, each with what its agent is doing; `live` is null before its first tool call. */
  activeRuns(): { run: Run; live: LiveActivity | null }[] {
    return [...this.active.keys()].flatMap(id => { const run = this.board.getRun(id); return run ? [{ run, live: this.live.get(id) ?? null }] : []; });
  }
  /** Ids of the runs in progress. */
  get activeRunIds(): string[] { return [...this.active.keys()]; }
  /** Refuse new runs and resolve once every active Pi child has exited on its own. */
  drain(): Promise<void> {
    this.draining = true;
    if (!this.active.size) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }
  /** Refuse new runs without waiting for the active ones, so a shutdown can finish pushes that might start a hook-fix run. */
  stopStarts(): void { this.draining = true; }
  async shutdown(reason = "server shutdown") {
    await Promise.all([...this.active].map(([id, child]) => new Promise<void>(resolve => {
      // A run still being brought up to date stops before Pi starts.
      if (!child || child.exitCode !== null || child.signalCode !== null) { if (!this.terminationReasons.has(id)) this.terminationReasons.set(id, reason); resolve(); return; }
      child.once("close", () => resolve());
      this.terminate(id, child, reason);
    })));
  }
}
