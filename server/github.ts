import { execFile } from "node:child_process";
import { command, worktrunkVersion } from "./platform.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AutoReviewJob, Board, Card, RepoBoard, Run } from "./board.js";
import { githubRepo, parsePullRequestUrl } from "./github-url.js";
import { githubMarkdown } from "./github-markdown.js";
import { conflictRepairRefusal, loopGuards } from "./repo-limits.js";
import { redact } from "./secrets.js";

// GitHub pull request integration. On a `github-pr` board a card is Done once its PR has merged on GitHub
// and the merge commit is on origin/main. Local main is only ever fast-forwarded to origin/main.
// `gh` is required: when it is missing or not signed in the board shows the error and nothing else happens.

export type PullRequest = {
  number: number; url: string; state: "OPEN" | "CLOSED" | "MERGED"; mergedAt: string | null;
  mergeCommit: { oid: string } | null; headRefName: string; headRefOid?: string; isDraft?: boolean;
  statusCheckRollup?: Check[];
};
/** One entry of `statusCheckRollup`: a CheckRun (name, workflowName) or a commit StatusContext (context). */
export type Check = {
  conclusion?: string | null; state?: string | null; status?: string | null;
  name?: string; context?: string; workflowName?: string; startedAt?: string; completedAt?: string; detailsUrl?: string; targetUrl?: string;
};
import type { PullRequestMerged, RepoPullRequest } from "../shared/api.js";
import { queueCommands, type MergeMethod, type QueueMethod } from "../shared/merge-method.js";
import { parse as parseYaml } from "yaml";
export type { RepoPullRequest };
const prFields = "number,url,state,mergedAt,mergeCommit,headRefName,headRefOid,isDraft,statusCheckRollup";
// statusCheckRollup is expensive: across 200 PRs on a busy repo GitHub's GraphQL API times out (HTTP 504).
// The batched list leaves it out; checks are fetched per open PR instead.
const listFields = "number,url,state,mergedAt,mergeCommit,headRefName,headRefOid,isDraft";
/** GitHub refuses a comment longer than this. */
const maxCommentChars = 65_536;
/** A comment body, redacted, and cut to fit GitHub's limit instead of failing to post. */
export function commentBody(body: string): string {
  const safe = redact(body);
  if (safe.length <= maxCommentChars) return safe;
  const note = "\n\n… (cut to fit GitHub's comment limit; the full text is on the Topiary card)";
  return safe.slice(0, maxCommentChars - note.length) + note;
}

type Exec = { stdout: string; stderr: string };
function run(bin: string, args: string[], cwd?: string, timeout = 60_000): Promise<Exec> {
  const started = Date.now(), label = redact(`${bin} ${args.filter(arg => !arg.startsWith("body=") && !arg.includes("\n")).slice(0, 6).join(" ").slice(0, 120)}`);
  return new Promise((resolve, reject) => {
    execFile(...command(bin, args), { cwd, timeout, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      console.debug(`[gh] ${error ? "FAILED" : "ok"} ${Date.now() - started}ms ${label}`);
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const { killed, signal } = error as { killed?: boolean; signal?: string | null };
        // Without output, Node's message is only "Command failed: <the command>", which says nothing about why.
        // A timeout kills the process with SIGTERM before it prints anything, so name the timeout instead.
        const detail = code === "ENOENT" ? `${bin} is not installed or not on PATH`
          : (stderr || stdout).trim() || (killed && signal === "SIGTERM" ? `${bin} ${args[0] === "-C" ? args[2] : args[0]} timed out after ${Math.round(timeout / 1000)}s`
            : signal ? `${bin} was stopped by ${signal}` : `${bin} exited with code ${typeof code === "number" ? code : "unknown"} and printed nothing`);
        reject(Object.assign(new Error(detail.slice(0, 4000)), { exitCode: typeof code === "number" ? code : (error as { code?: unknown }).code, stdout }));
      } else resolve({ stdout, stderr });
    });
  });
}
const git = async (repo: string, ...args: string[]) => (await run("git", ["-C", repo, ...args])).stdout.trim();
async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  try { await run("git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant]); return true; }
  catch (error) { if ((error as { exitCode?: unknown }).exitCode === 1) return false; throw error; }
}

/** Throws the reason `gh` cannot be used: not installed, or `gh auth status` fails. */
async function checkGh(ghBin: string): Promise<void> {
  try { await run(ghBin, ["--version"], undefined, 15_000); }
  catch (error) { throw new Error(`GitHub CLI unavailable: ${(error as Error).message}`); }
  try { await run(ghBin, ["auth", "status", "--hostname", "github.com"], undefined, 15_000); }
  catch (error) { throw new Error(`GitHub CLI is not signed in (gh auth status failed): ${(error as Error).message}`); }
}

/** Judge the exact commit being published, not either branch tip at a later poll. A Git error is not a verdict. */
export async function repairStillConflicts(card: Card, runId: string, worktree: string, head: string): Promise<boolean | null> {
  if (card.conflictRepairRunId !== runId || !card.conflictRepairMain) return null;
  try { await git(worktree, "merge-tree", "--write-tree", "--no-messages", head, card.conflictRepairMain); return false; }
  catch (error) { if ((error as { exitCode?: unknown }).exitCode === 1) return true; throw error; }
}

/** `git fetch origin --prune`. A fetch failure is a board error. */
export async function fetchOrigin(repo: string): Promise<void> {
  try { await git(repo, "fetch", "origin", "--prune", "--quiet"); }
  catch (error) { throw new Error(`git fetch origin failed: ${(error as Error).message}`); }
}

/**
 * Fast-forwards the main checkout to origin/main. The main checkout is never a workspace, so local main is
 * always clean and behind or equal to origin/main. When that does not hold, nothing is reset, rebased, stashed,
 * or forced: the problem is thrown so the board can show it. Untracked files do not count as dirty; Git still
 * refuses a fast-forward that would overwrite one. Returns true when main moved.
 */
export async function fastForwardMain(repo: string): Promise<boolean> {
  try { await git(repo, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"); }
  catch { throw new Error("origin/main does not exist; fetch the repository's origin and check its default branch is main"); }
  let head = "";
  try { head = await git(repo, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { /* Detached HEAD. */ }
  if (head !== "main") throw new Error(`The repository root is ${head ? `on branch ${head}` : "in detached HEAD"}, not main. Check out main at ${repo}; Topiary keeps it in step with origin/main`);
  const dirty = (await run("git", ["-C", repo, "status", "--porcelain", "--untracked-files=no"])).stdout.split("\n").filter(Boolean).map(line => line.slice(3));
  if (dirty.length) throw new Error(`Local main at ${repo} has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}). Topiary fast-forwards main only from a clean checkout; commit them on a branch or discard them`);
  const ahead = Number(await git(repo, "rev-list", "--count", "origin/main..main"));
  const behind = Number(await git(repo, "rev-list", "--count", "main..origin/main"));
  if (ahead) throw new Error(`Local main ${behind ? "has diverged from" : "is ahead of"} origin/main (${ahead} local commit${ahead === 1 ? "" : "s"}${behind ? `, ${behind} behind` : ""}). Topiary only fast-forwards main; move the local commits to a branch and reset main yourself`);
  if (!behind) return false;
  try { await git(repo, "merge", "--ff-only", "--quiet", "origin/main"); }
  catch (error) { throw new Error(`Fast-forward of main to origin/main failed: ${(error as Error).message}`); }
  return true;
}

const failed = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
const unfinished = ["", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING", "REQUESTED"];
// Failures an agent can act on. A cancelled or action-required check needs a person, not a code change.
const fixable = ["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"];
const outcome = (check: Check) => (check.conclusion || check.state || check.status || "").toUpperCase();
const checkName = (check: Check) => check.context ?? [check.workflowName, check.name].filter(Boolean).join(" / ");

/**
 * The newest run of each check. The rollup keeps every run on the head commit, so a check that was
 * cancelled and rerun, or that failed and then passed, appears more than once; only the newest counts.
 */
function latestChecks(pr: Pick<PullRequest, "statusCheckRollup">): Check[] {
  const latest = new Map<string, Check>();
  (pr.statusCheckRollup ?? []).forEach((check, index) => {
    const key = checkName(check) || `#${index}`, seen = latest.get(key);
    if (!seen || (check.startedAt ?? "") >= (seen.startedAt ?? "")) latest.set(key, check);
  });
  return [...latest.values()];
}

/** One-word state of a PR's checks, or null when it has none. */
export function checksState(pr: Pick<PullRequest, "statusCheckRollup">): string | null {
  const checks = latestChecks(pr);
  if (!checks.length) return null;
  if (checks.some(check => failed.includes(outcome(check)))) return "failing";
  if (checks.some(check => unfinished.includes(outcome(check)))) return "pending";
  return "passing";
}

/** Checks whose newest run failed in a way a code change can fix. */
export function fixableFailures(pr: Pick<PullRequest, "statusCheckRollup">): Check[] {
  return latestChecks(pr).filter(check => fixable.includes(outcome(check)));
}

/** GitHub Actions job id from a check's details link, when the check is an Actions job. */
function actionsJobId(check: Check): string | undefined {
  return (check.detailsUrl || check.targetUrl || "").match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
}

/** `gh run view --log-failed` output reduced to its last lines, without the job/step/timestamp prefix or colour codes. */
export function trimFailedLog(log: string, maxLines = 60, maxChars = 4000): string {
  const lines = log.split("\n")
    .map(line => line.replace(/^[^\t]*\t[^\t]*\t\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[\d;]*m/g, "").replace(/\^\[\[[\d;]*m/g, "").trimEnd())
    .filter(line => line && !/^##\[(group|endgroup)\]/.test(line));
  return lines.slice(-maxLines).join("\n").slice(-maxChars);
}

const draftCi = "CI is failing on a draft PR. Topiary doesn't send drafts back for CI fixes; mark the PR ready for review and it will.";

/** Most automatic CI fix runs per card. After that a failing PR waits for the operator. */
export const maxCiReworks = loopGuards.ciFixRuns;
const ciFixUnchanged = (head: string) => `The CI fix run made no change, so CI still fails at ${head.slice(0, 12)}. Read its report, then rerun the failed checks on GitHub or fix it in the card worktree.`;

/**
 * A comment, review, or inline review comment on a PR, as `GitHub.prComments` reads it. `reviewId` ties an inline
 * comment to its review. `at` is when it was posted; a pending (unsubmitted) review has none and is never read.
 */
export type PrComment = { id: string; at: string; author: string; association: string; body: string; path?: string; line?: number | null; reviewId?: string };
/** One change a person asked Topiary for on GitHub, as the agent's prompt lists it. */
export type PrRequest = { author: string; comment: string; path?: string; line?: number | null };
// Only people with a say in the repository can send a card back; anyone else's comment is just a comment.
const trustedAssociations = ["OWNER", "MEMBER", "COLLABORATOR"];
const mentionsTopiary = (body: string) => /^\s*\/topiary(?![\w-])/i.test(body);

/**
 * The requests in `comments` posted after `since`: each comment by a trusted author that starts with `/topiary`
 * (not `@topiary`, which would notify an unrelated GitHub account). A review whose summary starts that way brings all of its inline comments along, so "Request changes"
 * with `/topiary` in the summary sends the whole review. `latest` is the newest request's time, the next `since`.
 */
export function topiaryRequests(comments: PrComment[], since: string): { requests: PrRequest[]; latest: string | null; asked: PrComment[] } {
  const asked = comments.filter(item => item.at > since && trustedAssociations.includes(item.association) && mentionsTopiary(item.body));
  const reviews = new Set(asked.filter(item => !item.path).map(item => item.id));
  const picked = comments.filter(item => asked.includes(item) || (item.reviewId && reviews.has(item.reviewId) && item.body.trim()));
  return {
    requests: picked.map(item => ({ author: item.author, comment: item.body.trim().slice(0, 4000), ...(item.path ? { path: item.path, line: item.line } : {}) })),
    latest: asked.reduce<string | null>((max, item) => !max || item.at > max ? item.at : max, null),
    asked,
  };
}

const prCommentsQuery = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  comments(last: 100) { nodes { id createdAt authorAssociation author { login } body } }
  reviews(last: 50) { nodes { id submittedAt authorAssociation author { login } body comments(first: 100) { nodes { id createdAt authorAssociation author { login } body path line originalLine } } } }
} } }`;

/** Where Mergify reads its config, in its order; detection only needs to know one exists. */
const mergifyConfigs = [".mergify.yml", ".mergify/config.yml", ".github/mergify.yml"];
// Read from refs/heads/main explicitly: a tag or other ref named main must not stand in for the branch.
const mergeConfigQuery = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: "refs/heads/main") { name }
  ${mergifyConfigs.map((path, index) => `mergify${index}: object(expression: "refs/heads/main:${path}") { oid }`).join(" ")}
  trunk: object(expression: "refs/heads/main:.trunk/trunk.yaml") { oid ... on Blob { text isTruncated } } } }`;
const mainChecksQuery = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: "refs/heads/main") { target { oid ... on Commit { statusCheckRollup { state } } } } } }`;
const mergeStateQuery = `query($owner: String!, $name: String!, $number: Int!) { viewer { login } repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  state isDraft baseRefName headRefOid mergeable isMergeQueueEnabled isInMergeQueue autoMergeRequest { enabledAt }
  mergedBy { login } mergeCommit { oid parents { totalCount } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
} } }`;
/** What automatic merging needs to know about one PR, read live from GitHub in one call. `checks` is the combined state of `checksOf`, its newest commit. */
export type MergeState = {
  viewer: string; state: PullRequest["state"]; isDraft: boolean; baseRefName: string; headRefOid: string; mergeable: string;
  isMergeQueueEnabled: boolean; isInMergeQueue: boolean; autoMerge: boolean; mergedBy: string | null; mergeCommit: string | null; mergeParents: number;
  checksOf: string | null; checks: string | null;
};

/** The reaction Topiary leaves on a `/topiary` comment it has read. GitHub's set has no pie; eyes says "seen". */
const acknowledgedReaction = "eyes";

/** How gh reports a missing or rejected sign-in on any command. */
const signedOut = /HTTP 401|Bad credentials|not logged in|gh auth login/i;
/** How long a passing `check()` is reused. `gh auth status` calls GitHub's API, which costs most of a second. */
const checkTtlMs = 10 * 60_000;
/** A gh call failed because gh is signed out. Board sync lets it through instead of filing it on one card. */
class GhSignedOutError extends Error {}

export class GitHub {
  private checkedAt = 0;
  private checking?: Promise<void>;
  /**
   * Per head branch (`owner/name:branch`): the end of Topiary's last queue comment or push there, and how many pushes
   * have ended. Keyed by branch, not PR, because a push changes the head of every open PR from the branch at once.
   */
  private branchWrites = new Map<string, { tail: Promise<void>; pushes: number }>();
  constructor(private readonly ghBin = "gh", private readonly cwd?: string) {}
  private branchWrite(repo: string, branch: string) {
    const key = `${repo.toLowerCase()}:${branch}`;
    let entry = this.branchWrites.get(key);
    if (!entry) this.branchWrites.set(key, entry = { tail: Promise.resolve(), pushes: 0 });
    return entry;
  }
  /**
   * Runs `work` after every queue comment and push Topiary started earlier on `branch`'s pull requests has finished, and
   * before any started later begins, so a queue command and a push that changes the PR's head never interleave.
   */
  exclusive<T>(repo: string, branch: string, work: () => Promise<T>): Promise<T> {
    const entry = this.branchWrite(repo, branch), result = entry.tail.then(work);
    entry.tail = result.then(() => {}, () => {});
    return result;
  }
  /** How many of Topiary's pushes to `branch` have ended; a queue command checks no push ended since its checks began. */
  pushesEnded(repo: string, branch: string): number { return this.branchWrite(repo, branch).pushes; }
  /** Records the end, whatever its outcome, of a push to `branch`; see `pushToPullRequest`. */
  pushEnded(repo: string, branch: string): void { this.branchWrite(repo, branch).pushes++; }
  private async gh(args: string[]): Promise<string> { return (await this.ghRun(args)).stdout; }
  private async ghRun(args: string[]): Promise<Exec> {
    try { return await run(this.ghBin, args, this.cwd); }
    catch (error) {
      // A sign-out after a cached check shows up here first; forget the check so the next one runs for real.
      if (!signedOut.test((error as Error).message)) throw error;
      this.checkedAt = 0;
      throw new GhSignedOutError(`GitHub CLI is not signed in: ${(error as Error).message}`);
    }
  }
  /** `checkGh`, reusing a pass for 10 minutes. A failure is never reused. */
  check(): Promise<void> {
    if (Date.now() - this.checkedAt < checkTtlMs) return Promise.resolve();
    this.checking ??= checkGh(this.ghBin)
      .then(() => { this.checkedAt = Date.now(); })
      .finally(() => { this.checking = undefined; });
    return this.checking;
  }
  /** Recent PRs in the repository, newest first. One call per board per tick. */
  async listPullRequests(repo: string): Promise<PullRequest[]> {
    return JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--state", "all", "--limit", "200", "--json", listFields])) as PullRequest[];
  }
  /** Open PRs for the Pull requests page: the cheap fields, about a second even on a busy repo. */
  async listOpenPullRequests(repo: string, author?: string): Promise<RepoPullRequest[]> {
    return JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--state", "open", ...(author ? ["--author", author] : []), "--limit", "1000", "--json", "number,title,url,author,headRefName,headRefOid,isDraft,updatedAt,createdAt,labels,assignees"])) as RepoPullRequest[];
  }
  /** The fields GitHub is slow to compute (seconds on a busy repo), fetched apart so they never hold up the list. */
  async listOpenPullRequestExtras(repo: string): Promise<(Pick<RepoPullRequest, "number" | "additions" | "deletions" | "reviewDecision"> & { mergeable?: string; statusCheckRollup?: Check[] })[]> {
    return JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", "number,reviewDecision,additions,deletions,mergeable,statusCheckRollup"]));
  }
  /** CI checks of one PR. */
  async checks(repo: string, number: number): Promise<PullRequest["statusCheckRollup"]> {
    return (JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "statusCheckRollup"])) as PullRequest).statusCheckRollup ?? [];
  }
  /** Whether GitHub can merge one PR into its base. `UNKNOWN` while GitHub is still working it out. */
  async mergeable(repo: string, number: number): Promise<NonNullable<RepoPullRequest["mergeable"]>> {
    return (JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "mergeable"])) as RepoPullRequest).mergeable ?? "UNKNOWN";
  }
  /** The failed steps' log of one GitHub Actions job. */
  async failedLog(repo: string, jobId: string): Promise<string> {
    return this.gh(["run", "view", "--job", jobId, "--repo", repo, "--log-failed"]);
  }
  /** The newest PR whose head is `branch`, if any. */
  async findByBranch(repo: string, branch: string): Promise<PullRequest | undefined> {
    const found = JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", prFields])) as PullRequest[];
    return found[0];
  }
  /** Every open PR whose head is `branch`, newest first; `findByBranch` sees only the newest PR in any state. */
  async openByBranch(repo: string, branch: string): Promise<number[]> {
    const found = JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--limit", "100", "--json", "number,state"])) as { number: number; state: string }[];
    return found.filter(pr => pr.state === "OPEN").map(pr => pr.number);
  }
  async view(repo: string, number: number): Promise<PullRequest> {
    return JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", prFields])) as PullRequest;
  }
  /**
   * Why `main` on GitHub accepts changes only through pull requests, or null when direct pushes are allowed.
   * Checks the branch rules (rulesets) and then classic branch protection. Throws when GitHub cannot say.
   */
  async mainPullRequestRule(repo: string): Promise<string | null> {
    const rules = JSON.parse(await this.gh(["api", `repos/${repo}/rules/branches/main`])) as { type?: string }[];
    const rule = rules.find(item => item.type === "pull_request" || item.type === "merge_queue");
    if (rule) return `a ruleset requires ${rule.type === "merge_queue" ? "a merge queue" : "a pull request"}`;
    let protection: { required_pull_request_reviews?: unknown };
    try { protection = JSON.parse(await this.gh(["api", `repos/${repo}/branches/main/protection`])); }
    catch (error) {
      if (/Branch not protected/i.test((error as Error).message)) return null;
      throw new Error(`could not read branch protection: ${(error as Error).message}`);
    }
    return protection.required_pull_request_reviews ? "branch protection requires a pull request" : null;
  }
  /**
   * Squash-merges a PR, with `head` only while its head is still that commit: GitHub refuses if anyone pushed since.
   * Never `--admin`, so branch protection and required reviews still apply. `gh` errors are thrown verbatim.
   */
  async merge(repo: string, number: number, head?: string): Promise<{ alreadyMerged: boolean }> {
    const { stdout, stderr } = await this.ghRun(["pr", "merge", String(number), "--repo", repo, "--squash", ...(head ? ["--match-head-commit", head] : [])]);
    // gh exits 0 on a PR someone merged first and only warns, so that warning is the one sign nothing merged now.
    return { alreadyMerged: /was already merged/i.test(`${stdout}\n${stderr}`) };
  }
  /** main's current tip on GitHub and the combined state of its checks (`SUCCESS`, `FAILURE`, `ERROR`, `PENDING`, `EXPECTED`), or null when it has none. */
  async mainChecks(repo: string): Promise<{ sha: string; state: string | null }> {
    const [owner, name] = repo.split("/");
    const target = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${mainChecksQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`])).data?.repository?.ref?.target;
    if (!target?.oid) throw new Error(`GitHub reports no main branch for ${repo}`);
    return { sha: target.oid, state: target.statusCheckRollup?.state ?? null };
  }
  /**
   * The main branch's merge queue config on GitHub, in one call: whether a Mergify config is there, and the text of
   * Trunk's `.trunk/trunk.yaml` (null when GitHub confirms there is none). Throws when GitHub cannot say, reports no
   * main branch, or has the file but not its whole text (binary, or cut short as too large), so an unreadable config
   * is never taken for an absent one.
   */
  async mergeConfig(repo: string): Promise<{ mergify: boolean; trunk: string | null }> {
    const [owner, name] = repo.split("/");
    const found = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${mergeConfigQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`])).data?.repository;
    if (!found?.ref) throw new Error(`GitHub reports no main branch for ${repo}`);
    const trunk = found.trunk;
    if (trunk && (typeof trunk.text !== "string" || trunk.isTruncated !== false))
      throw new Error(`GitHub did not return the whole of .trunk/trunk.yaml on main (${typeof trunk.text !== "string" ? "no text" : "truncated"})`);
    return { mergify: mergifyConfigs.some((_, index) => found[`mergify${index}`]), trunk: trunk ? trunk.text : null };
  }
  /** One PR's merge state, live; see `MergeState`. */
  async mergeState(repo: string, number: number): Promise<MergeState> {
    const [owner, name] = repo.split("/");
    const out = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${mergeStateQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])).data;
    const pr = out?.repository?.pullRequest;
    if (!pr) throw new Error(`GitHub did not return pull request #${number}`);
    const last = pr.commits?.nodes?.[0]?.commit;
    return {
      viewer: out.viewer?.login ?? "", state: pr.state, isDraft: !!pr.isDraft, baseRefName: pr.baseRefName ?? "", headRefOid: pr.headRefOid ?? "", mergeable: pr.mergeable ?? "UNKNOWN",
      isMergeQueueEnabled: !!pr.isMergeQueueEnabled, isInMergeQueue: !!pr.isInMergeQueue, autoMerge: !!pr.autoMergeRequest, mergedBy: pr.mergedBy?.login ?? null,
      mergeCommit: pr.mergeCommit?.oid ?? null, mergeParents: pr.mergeCommit?.parents?.totalCount ?? 0, checksOf: last?.oid ?? null, checks: last?.statusCheckRollup?.state ?? null,
    };
  }
  /** Marks a draft PR ready for review. */
  async ready(repo: string, number: number): Promise<void> {
    await this.gh(["pr", "ready", String(number), "--repo", repo]);
  }
  /** Posts a comment on a PR. The body may quote an agent's report, so it is redacted. */
  async comment(repo: string, number: number, body: string): Promise<void> {
    await this.gh(["pr", "comment", String(number), "--repo", repo, "--body", commentBody(body)]);
  }
  /** A PR's recent comments, reviews and inline review comments, in one GraphQL call. */
  async prComments(repo: string, number: number): Promise<PrComment[]> {
    const [owner, name] = repo.split("/");
    type Node = { id: string; createdAt?: string; submittedAt?: string | null; authorAssociation: string; author: { login: string } | null; body: string; path?: string; line?: number | null; originalLine?: number | null };
    const out = JSON.parse(await this.gh(["api", "graphql", "-f", `query=${prCommentsQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]));
    const pr = out.data.repository.pullRequest as { comments: { nodes: Node[] }; reviews: { nodes: (Node & { comments: { nodes: Node[] } })[] } };
    const item = (node: Node, at: string, extra: Partial<PrComment> = {}): PrComment => ({ id: node.id, at, author: node.author?.login ?? "ghost", association: node.authorAssociation, body: node.body ?? "", ...extra });
    return [
      ...pr.comments.nodes.map(node => item(node, node.createdAt!)),
      ...pr.reviews.nodes.filter(review => review.submittedAt).flatMap(review => [
        item(review, review.submittedAt!),
        ...review.comments.nodes.map(node => item(node, node.createdAt!, { path: node.path, line: node.line ?? node.originalLine ?? null, reviewId: review.id })),
      ]),
    ];
  }
  /** Reacts to a comment or review found by `prComments`, by its GraphQL node id. */
  async reactToNode(nodeId: string): Promise<void> {
    await this.gh(["api", "graphql", "-f", "query=mutation($id: ID!, $content: ReactionContent!) { addReaction(input: {subjectId: $id, content: $content}) { reaction { content } } }", "-f", `id=${nodeId}`, "-f", `content=${acknowledgedReaction.toUpperCase()}`]);
  }
  /** The signed-in GitHub user. */
  async viewer(): Promise<string> { return (await this.gh(["api", "user", "--jq", ".login"])).trim(); }
  /** Every comment on a PR, oldest first. */
  async listComments(repo: string, number: number): Promise<{ id: string; body: string; author: string }[]> {
    const out = await this.gh(["api", "--paginate", `repos/${repo}/issues/${number}/comments`, "--jq", ".[] | {id: (.id | tostring), body: .body, author: .user.login} | tojson"]);
    return out.split("\n").filter(Boolean).map(line => JSON.parse(line) as { id: string; body: string; author: string });
  }
  /** Posts a comment and returns its id. The body is redacted. */
  async createComment(repo: string, number: number, body: string): Promise<string> {
    return (await this.gh(["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${commentBody(body)}`, "--jq", ".id"])).trim();
  }
  /** A comment's body, or null when it no longer exists (someone deleted it). */
  async getComment(repo: string, commentId: string): Promise<string | null> {
    try { return (await this.gh(["api", `repos/${repo}/issues/comments/${commentId}`, "--jq", ".body"])).replace(/\n$/, ""); }
    catch (error) { if (/HTTP 404/.test((error as Error).message)) return null; throw error; }
  }
  /** Replaces a comment's body, redacted. */
  async editComment(repo: string, commentId: string, body: string): Promise<void> {
    await this.gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${commentBody(body)}`]);
  }
  /** Opens a PR ready for review and returns its URL. The title and body are redacted. `gh` errors (title rules, permissions) are thrown verbatim. */
  async create(repo: string, branch: string, title: string, body: string): Promise<string> {
    const output = await this.gh(["pr", "create", "--repo", repo, "--head", branch, "--base", "main", "--title", redact(title), "--body", redact(body)]);
    const url = output.trim().split("\n").reverse().find(line => parsePullRequestUrl(line.trim()));
    if (!url) throw new Error(`gh pr create did not print a pull request URL: ${output.trim().slice(0, 500)}`);
    return url.trim();
  }
}

/**
 * Topiary posts a new comment on its PRs when a person is needed (a loop cap reached, a request blocked, a fix run
 * that changed nothing), since a new comment notifies and an edit does not. Routine progress goes on the status comment
 * (`updatePullRequestStatus`). A comment that fails to post never blocks the work; it is logged.
 */
async function commentOnPullRequest(github: GitHub, repo: string, number: number | null | undefined, body: string): Promise<void> {
  if (!number) return;
  try { await postPullRequestComment(github, repo, number, body); }
  catch (error) { console.error(`Could not comment on ${repo}#${number}: ${error instanceof Error ? error.message : String(error)}`); }
}

const statusStart = (cardId: string) => `<!-- topiary-status ${cardId} -->`, statusEnd = "<!-- /topiary-status -->";
const summaryStart = "<!-- topiary-summary -->", summaryEnd = "<!-- /topiary-summary -->";
/** A long-lived PR keeps its newest lines; GitHub caps a comment at 65,536 characters. */
const maxStatusLines = 60;
const between = (body: string, start: string, end: string) => {
  const from = body.indexOf(start), to = body.indexOf(end, from + 1);
  return from < 0 || to < 0 ? undefined : body.slice(from + start.length, to);
};
function statusBody(cardId: string, lines: string[], summary: string | undefined): string {
  return [statusStart(cardId), "Topiary's progress on this pull request. Routine steps are added here; anything that needs a person gets its own comment.", "",
    ...lines.slice(-maxStatusLines), statusEnd,
    ...(summary ? [`${summaryStart}\n<details><summary>Latest run summary</summary>\n\n${summary}\n\n</details>\n${summaryEnd}`] : []),
    "", "Posted by Topiary"].join("\n");
}
/** Where Topiary keeps each card's status comment id. `Board` is one. */
export type StatusCommentStore = { getCard(cardId: string): Pick<Card, "prStatusComment"> | undefined; setPrStatusComment(cardId: string, value: string): void };
/** Per card, so two updates (a sync pass and a push) never read the same body and drop each other's line, or post two comments. */
const statusQueues = new Map<string, Promise<void>>();

/**
 * Routine progress (sent back for CI, conflict repair started, a fix or update pushed) goes on one Topiary status
 * comment per PR, edited in place with a new timeline line each time, so it does not bury human review. Edits notify
 * nobody, so anything that needs a person goes through `commentOnPullRequest` instead. The comment id is stored on the
 * card; a comment someone deleted is posted again. `summary` replaces the run summary shown under the timeline. Like
 * `commentOnPullRequest`, a failure is logged and never blocks the work.
 */
export function updatePullRequestStatus(github: GitHub, store: StatusCommentStore, cardId: string, repo: string, number: number | null | undefined, line: string, summary?: string): Promise<void> {
  if (!number) return Promise.resolve();
  const next = (statusQueues.get(cardId) ?? Promise.resolve())
    .then(() => appendStatus(github, store, cardId, repo, number, line, summary))
    .catch(error => console.error(`Could not update Topiary's status comment on ${repo}#${number}: ${error instanceof Error ? error.message : String(error)}`));
  statusQueues.set(cardId, next);
  void next.then(() => { if (statusQueues.get(cardId) === next) statusQueues.delete(cardId); });
  return next;
}
async function appendStatus(github: GitHub, store: StatusCommentStore, cardId: string, repo: string, number: number, line: string, summary: string | undefined): Promise<void> {
  const key = `${repo}#${number}:`, stored = store.getCard(cardId)?.prStatusComment;
  const entry = `- ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC: ${githubMarkdown(line).replace(/\s*\n\s*/g, " ").trim()}`;
  const id = stored?.startsWith(key) ? stored.slice(key.length) : undefined;
  if (id) {
    const body = await github.getComment(repo, id);
    if (body !== null) {
      const lines = (between(body, statusStart(cardId), statusEnd) ?? "").split("\n").filter(item => item.startsWith("- "));
      await github.editComment(repo, id, statusBody(cardId, [...lines, entry], summary ?? between(body, summaryStart, summaryEnd)?.match(/<\/summary>\n\n([\s\S]*)\n\n<\/details>/)?.[1]));
      return;
    }
    console.log(`[status ${repo}#${number}] Topiary's status comment ${id} was deleted; posting a new one`);
  }
  const created = await github.createComment(repo, number, statusBody(cardId, [entry], summary));
  store.setPrStatusComment(cardId, `${key}${created}`);
}
/** Like `commentOnPullRequest`, but a failure to post is thrown, for comments that must not be lost. */
export function postPullRequestComment(github: GitHub, repo: string, number: number, body: string): Promise<void> {
  // Text only: GitHub's image proxy can't reach a Topiary server, so it can't show the packaged icons.
  return github.comment(repo, number, `${githubMarkdown(body)}\n\nPosted by Topiary`);
}

/** Runs a reaction; one that fails is logged, never blocking the work it acknowledges. */
async function acknowledge(react: () => Promise<void>, what: string): Promise<void> {
  try { await react(); }
  catch (error) { console.error(`Could not react to ${what}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The repository `gh` should query for a github-pr board. */
export function boardGithubRepo(repoBoard: Pick<RepoBoard, "remoteUrl">): string {
  const repo = githubRepo(repoBoard.remoteUrl);
  if (!repo) throw new Error("github-pr integration requires the board's remote to be a GitHub repository link (https://github.com/OWNER/REPO)");
  return repo;
}

/**
 * Checks whether the board's GitHub `main` only accepts pull requests and records it, with a note for board settings.
 * With `switchMode` (a remote was just set), a protected main moves the board to github-pr unless the operator chose
 * its mode. When `gh` is missing, signed out, or GitHub cannot say, the mode is left alone and the note says why.
 */
export async function detectGithubIntegration(board: Board, boardId: string, github: GitHub, switchMode: boolean): Promise<RepoBoard | undefined> {
  const before = board.getBoard(boardId);
  const repo = before && githubRepo(before.remoteUrl);
  if (!before || !repo) return before;
  let rule: string | null;
  try {
    await github.check();
    rule = await github.mainPullRequestRule(repo);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return board.recordGithubProtection(boardId, before.remoteUrl, null,
      `Could not check whether main on ${repo} requires pull requests, so Integration was left as is: ${message}`, false);
  }
  if (!rule) return board.recordGithubProtection(boardId, before.remoteUrl, false, `main on ${repo} accepts direct pushes, so Local merge works.`, switchMode);
  const after = board.recordGithubProtection(boardId, before.remoteUrl, true, `main on ${repo} only accepts pull requests (${rule}).`, switchMode);
  if (!after || after.remoteUrl !== before.remoteUrl) return after;
  const outcome = after.integration === "github-pr"
    ? (before.integration === "local" ? " Topiary switched Integration to GitHub pull requests." : "")
    : after.integrationChosen ? " Integration stays Local merge because you chose it; Approve merges into local main only." : " Choose an Integration mode: Approve refuses to merge locally until you do.";
  return board.recordGithubProtection(boardId, after.remoteUrl, true, `main on ${repo} only accepts pull requests (${rule}).${outcome}`, false);
}

/**
 * How main's config on GitHub says PRs merge: a Mergify config means its queue, a top-level `merge` key in Trunk's
 * `.trunk/trunk.yaml` means Trunk's merge queue (the file alone may only configure Trunk Check), and anything else
 * merges directly. Throws when GitHub cannot say or Trunk's config is not valid YAML, so an unreadable main is never
 * taken for one without a queue.
 */
export async function detectMergeMethod(github: GitHub, repo: string): Promise<MergeMethod> {
  const config = await github.mergeConfig(repo);
  if (config.mergify) return "mergify";
  if (config.trunk === null) return "direct";
  let trunk: unknown;
  try { trunk = parseYaml(config.trunk); }
  catch (error) { throw new Error(`.trunk/trunk.yaml on main is not valid YAML: ${error instanceof Error ? error.message : String(error)}`); }
  return trunk !== null && typeof trunk === "object" && !Array.isArray(trunk) && Object.hasOwn(trunk, "merge") ? "trunk" : "direct";
}

/**
 * The board's merge method: the operator's choice, else what main's config on GitHub says now, recorded for the
 * settings. When it cannot be read the board records that it does not know, and this throws: nothing merges on a guess.
 */
export async function mergeMethodOf(board: Board, github: GitHub, repoBoard: RepoBoard): Promise<MergeMethod> {
  if (repoBoard.mergeMethodChosen && repoBoard.mergeMethod) return repoBoard.mergeMethod;
  const repo = boardGithubRepo(repoBoard);
  let detected: MergeMethod | null = null, failure: unknown;
  try { detected = await detectMergeMethod(github, repo); }
  catch (error) { failure = error; }
  // A remote changed while GitHub was asked is another repository; its own detection writes its value.
  const current = board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl ? board.recordDetectedMergeMethod(repoBoard.id, detected) : undefined;
  if (current?.mergeMethodChosen && current.mergeMethod) return current.mergeMethod;
  if (detected) return detected;
  if (failure instanceof GhSignedOutError) throw failure;
  throw new Error(`Topiary could not read how ${repo} merges pull requests from main's config on GitHub, so it merges nothing until it can: ${failure instanceof Error ? failure.message : String(failure)}`);
}

/** Why GitHub's live state of a PR does not allow an unattended merge or queue at `head`; GitHub's own merge queue is checked apart. */
const liveBlocks = (live: MergeState, head: string) => live.state !== "OPEN" || live.isDraft || live.headRefOid !== head || live.checksOf !== head ||
  live.checks !== "SUCCESS" || live.mergeable !== "MERGEABLE" || live.baseRefName !== "main" || live.isInMergeQueue || live.autoMerge;
const methodNames: Record<MergeMethod, string> = { direct: "a direct squash merge", mergify: queueCommands.mergify.queue, trunk: queueCommands.trunk.queue };
/** The merge button was pressed on a view that no longer matches GitHub or the board: nothing was merged or queued. */
export class StaleMergeError extends Error {}

/**
 * The Pull requests page's merge button. `shown` is what the page displayed: the board's method and the PR head. A
 * changed method or head is refused (`StaleMergeError`) rather than merged some other way. A direct board squash-merges
 * at that head; a queue board posts its command alone among Topiary's pushes to the PR (`postQueueCommand`). The
 * outcome is what GitHub reports afterwards, not what the command implies.
 */
export async function mergePullRequest(board: Board, github: GitHub, repoBoard: RepoBoard, number: number, shown: { method: MergeMethod; head: string }): Promise<PullRequestMerged> {
  const repo = boardGithubRepo(repoBoard), method = await mergeMethodOf(board, github, repoBoard);
  if (method !== shown.method) throw new StaleMergeError(`This repository's pull requests now merge with ${methodNames[method]}, not ${methodNames[shown.method]}, so nothing was merged. Check pull request #${number} and press again`);
  if (method === "direct") {
    // GitHub refuses when the head moved since the page showed it.
    await github.merge(repo, number, shown.head);
    const after = await github.mergeState(repo, number);
    return { outcome: after.state === "MERGED" ? "merged" : after.isInMergeQueue ? "queued" : "open" };
  }
  const changed = (pr: PullRequest) => pr.state !== "OPEN" || pr.headRefOid !== shown.head
    ? new StaleMergeError(`Pull request #${number} changed since the page loaded (it is ${pr.state.toLowerCase()} at ${(pr.headRefOid ?? "").slice(0, 12)}), so nothing was queued. Check it and press again`) : undefined;
  const before = await github.view(repo, number);
  const early = changed(before);
  if (early) throw early;
  return github.exclusive(repo, before.headRefName, async () => {
    // Read again with the branch to ourselves: a push may have moved the head while this waited.
    const pr = await github.view(repo, number), late = changed(pr);
    if (late) throw late;
    if (pr.headRefName !== before.headRefName) throw new StaleMergeError(`Pull request #${number} now comes from ${pr.headRefName}, not ${before.headRefName}, so nothing was queued. Check it and press again`);
    // The board as it is now, after every lookup: nothing is awaited from here until the comment is recorded.
    const now = board.getBoard(repoBoard.id);
    if (now?.remoteUrl !== repoBoard.remoteUrl) throw new StaleMergeError(`This board's repository changed since the page loaded, so nothing was queued on pull request #${number}`);
    if (now.mergeMethod !== shown.method) throw new StaleMergeError(`This repository's pull requests now merge with ${now.mergeMethod ? methodNames[now.mergeMethod] : "a method Topiary has not read yet"}, not ${methodNames[shown.method]}, so nothing was queued. Check pull request #${number} and press again`);
    await postQueueCommand(board, github, repo, number, method);
    // GitHub confirmed the comment, not that the queue accepted it.
    return { outcome: "posted" };
  });
}

/**
 * Posts `method`'s queue command on PR `number`; callers hold `GitHub.exclusive` for its branch. The queue is recorded
 * first, so a push waiting for the PR takes it out again. A failed post keeps the record, since the comment may still
 * have reached GitHub: the next push takes the PR out, and a dequeue of a PR that is not queued does no harm.
 */
async function postQueueCommand(board: Board, github: GitHub, repo: string, number: number, method: QueueMethod): Promise<void> {
  board.recordQueued(repo, number, method);
  await github.comment(repo, number, queueCommands[method].queue);
}

/**
 * Runs `push`, which moves `branch` on GitHub, alone among Topiary's queue commands and pushes for that branch. Every
 * open PR from the branch (the push changes all their heads) is first taken out of each merge queue Topiary put it in,
 * with that queue's own command, so no queue merges a head nobody approved. Each queue stays recorded until its own
 * dequeue comment succeeds; if one fails, or GitHub cannot list the branch's PRs, nothing is pushed (delivery/I4).
 */
export async function pushToPullRequest<T>(board: Board, github: GitHub, repo: string, branch: string, step: (text: string) => void, push: () => Promise<T>): Promise<T> {
  step(`Waiting for Topiary's earlier queue comments and pushes on ${branch}`);
  return github.exclusive(repo, branch, async () => {
    let open: number[];
    try { open = await github.openByBranch(repo, branch); }
    catch (error) { throw new Error(`Topiary could not list the open pull requests from ${branch}, so it cannot tell whether one is in a merge queue, and pushed nothing: ${error instanceof Error ? error.message : String(error)}`); }
    for (const number of open) {
      for (const method of board.queuesOf(repo, number)) {
        const command = queueCommands[method].dequeue;
        step(`Taking pull request #${number} out of the merge queue (${command})`);
        try { await github.comment(repo, number, command); }
        catch (error) { throw new Error(`Topiary could not take pull request #${number} out of the merge queue with ${command}, so it pushed nothing: ${error instanceof Error ? error.message : String(error)}`); }
        board.clearQueued(repo, number, method);
      }
    }
    try { return await push(); }
    finally { github.pushEnded(repo, branch); }
  });
}

/** The repository a card's PR lives in: its override link's repository, else the board's. */
function prRepo(card: Card, repo: string): string {
  return (card.prOverrideUrl && parsePullRequestUrl(card.prOverrideUrl)?.repo) || repo;
}

/** The PR linked to a card: its override URL if set, else the newest PR from its branch. */
export async function linkedPullRequest(github: GitHub, repo: string, card: Card, recent?: PullRequest[]): Promise<PullRequest | undefined> {
  // A confirmed merge is settled by number, even if someone opens another PR for the branch.
  if (card.prState === "MERGED" && card.prNumber) return recent?.find(pr => pr.number === card.prNumber && pr.state === "MERGED") ?? github.view(prRepo(card, repo), card.prNumber);
  if (card.prOverrideUrl) {
    const link = parsePullRequestUrl(card.prOverrideUrl);
    if (!link) throw new Error(`Invalid pull request link ${card.prOverrideUrl}`);
    return recent?.find(pr => pr.number === link.number) ?? github.view(link.repo, link.number);
  }
  const branch = `topiary/${card.id}`;
  const known = recent?.find(pr => pr.headRefName === branch);
  if (known || (recent && !card.prNumber)) return known;
  return github.findByBranch(repo, branch);
}

/**
 * The github-pr timer. Every tick visits each github-pr board at most once per `intervalMs`:
 * check `gh`, fetch origin, settle Review cards from their PRs, then fast-forward local main.
 * Any failure is recorded as the board's integration error, which pauses auto pickup; success clears it.
 * A failed fetch is the exception: networks drop and fetches time out, so for `fetchGraceMs` it is only a
 * warning and the pass stops there (settling against a stale origin/main could misjudge a merge). It becomes
 * an error once fetches have failed for longer than that.
 */
export class GitHubSync {
  private timer?: ReturnType<typeof setInterval>;
  /** Set by shutdown: a pass still in flight then finds the database closed, and must end quietly instead of crashing the server. */
  private stopped = false;
  private lastRun = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();
  /** When fetching first failed in the current run of failures, per board. */
  private fetchFailingSince = new Map<string, number>();
  fetchGraceMs = 5 * 60_000;
  /** Called after a card's pull request merges and the card is Done; brings the cards that depend on it up to date. */
  onMerged: (cardId: string) => Promise<unknown> = async () => {};
  /** Called with the repository after a pass fast-forwarded local main; checks local Review cards against the new main. */
  onMainMoved: (repo: string) => Promise<unknown> = async () => {};
  /** `rework` starts a fix run on a card whose PR failed CI; without it failures are only shown. */
  constructor(private readonly board: Board, private readonly dataDir: string, private readonly github: GitHub, private readonly wtBin?: string, private readonly intervalMs = 60_000,
    private readonly rework?: (card: Card) => unknown, private readonly autoApprove?: (card: Card) => Promise<unknown>) {}
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), 5000);
    void this.tick();
  }
  shutdown(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  /** Starts due boards; resolves when the boards it started have finished. */
  async tick(force = false): Promise<void> {
    const due = this.board.listBoards().filter(item => item.integration === "github-pr" &&
      (force || Date.now() - (this.lastRun.get(item.id) ?? 0) >= this.intervalMs));
    await Promise.all(due.map(item => this.syncBoard(item.id)));
  }
  /** Runs one board now, sharing an in-flight pass instead of starting a second one. */
  syncBoard(boardId: string): Promise<void> {
    const existing = this.inFlight.get(boardId);
    if (existing) return existing;
    this.lastRun.set(boardId, Date.now());
    const pass = this.syncBoardOnce(boardId).finally(() => this.inFlight.delete(boardId));
    this.inFlight.set(boardId, pass);
    return pass;
  }
  private async syncBoardOnce(boardId: string): Promise<void> {
    const repoBoard = this.board.getBoard(boardId);
    if (!repoBoard || repoBoard.integration !== "github-pr") return;
    try {
      const repo = boardGithubRepo(repoBoard);
      await this.github.check();
      try { await fetchOrigin(repoBoard.repo); this.fetchFailingSince.delete(boardId); }
      catch (error) {
        const since = this.fetchFailingSince.get(boardId) ?? Date.now();
        this.fetchFailingSince.set(boardId, since);
        if (Date.now() - since >= this.fetchGraceMs) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (this.board.getBoard(boardId)?.integrationWarning !== message) console.error(`GitHub sync for ${repoBoard.repo}: ${message} (retrying)`);
        this.board.setIntegrationWarning(boardId, message);
        return;
      }
      const syncStart = Date.now();
      // Before any merge: main's config may have gained or lost a merge queue since the last pass. When it cannot be
      // read the board records that, and automatic merging waits.
      try { await mergeMethodOf(this.board, this.github, repoBoard); }
      catch (error) { if (error instanceof GhSignedOutError) throw error; console.error(`[sync ${repo}] ${error instanceof Error ? error.message : String(error)}`); }
      // main's checks drive the pause banner every pass, whether or not a card is ready to merge.
      if (repoBoard.autoMergeEnabled) await this.mergingPaused(repoBoard, repo);
      for (const pending of this.board.listPendingHandoffs(repoBoard.repo)) {
        try { await postPullRequestComment(this.github, repo, pending.prNumber, pending.handoff); this.board.setHandoffPending(pending.runId, false); }
        catch (error) { console.error(`Could not post the reviewer's findings on ${repo}#${pending.prNumber}: ${error instanceof Error ? error.message : String(error)} (retrying)`); }
      }
      await this.settleCards(repoBoard, repo);
      // After the fast-forward, not from `onMerged`: a card checked against main must see the main the merge produced.
      if (await fastForwardMain(repoBoard.repo)) {
        try { await this.onMainMoved(repoBoard.repo); }
        catch (error) { console.error(`[sync ${repo}] could not check Review cards against the new main: ${error instanceof Error ? error.message : String(error)}`); }
      }
      console.debug(`[sync ${repo}] settled ${this.board.listPullRequestCards(repoBoard.repo).length} PR card(s) in ${Date.now() - syncStart}ms`);
      this.board.recordIntegrationSync(boardId);
    } catch (error) {
      if (this.stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      if (this.board.getBoard(boardId)?.integrationError !== message) console.error(`GitHub sync for ${repoBoard.repo}: ${message}`);
      this.board.setIntegrationError(boardId, message);
    }
  }
  private async settleCards(repoBoard: RepoBoard, repo: string): Promise<void> {
    const cards = this.board.listPullRequestCards(repoBoard.repo);
    if (!cards.length) return;
    // The batched list is only a shortcut. When GitHub fails it (an HTTP 504 on a busy repo), each card is
    // looked up on its own, so one slow query does not stop every card from linking or settling.
    let recent: PullRequest[] | undefined;
    try { recent = await this.github.listPullRequests(repo); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      console.error(`GitHub sync for ${repoBoard.repo}: gh pr list failed, checking each card on its own: ${error instanceof Error ? error.message : String(error)}`); }
    for (const card of cards) {
      try {
        let pr = await linkedPullRequest(this.github, repo, card, recent);
        if (pr?.state === "OPEN" && !pr.statusCheckRollup) pr = { ...pr, statusCheckRollup: await this.github.checks(prRepo(card, repo), pr.number) };
        if (pr && this.board.getCard(card.id)?.attempts === card.attempts) await this.settle(repoBoard, card, pr, prRepo(card, repo));
      } catch (error) {
        if (error instanceof GhSignedOutError) throw error;
        this.board.recordPullRequestError(card.id, `Could not check the pull request: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  private async settle(repoBoard: RepoBoard, card: Card, pr: PullRequest, repo: string): Promise<void> {
    const checks = checksState(pr);
    if (pr.state !== "MERGED" && card.prState === "MERGED" && card.prNumber === pr.number) return;
    if (pr.state === "OPEN") {
      const refusal = this.refusal(card, pr.headRefOid);
      if (refusal) { this.board.recordPullRequest(card.id, { ...pr, checks, error: refusal }); return; }
      // A Failed card's open PR is a person's to finish: record it, but start no fix or conflict-repair runs.
      if (card.status === "failed") { this.board.recordPullRequest(card.id, { ...pr, checks }); return; }
      if (await this.pushCiFix(card, pr, repo)) return;
      const fresh = this.board.getCard(card.id) ?? card;
      const comments = await this.sendBackComments(fresh, pr, repo);
      const sentBack = comments && !comments.blockMerge ? comments : this.board.hasReviewHandoff(card.id) ? {} :
        await this.sendBackConflict(fresh, pr, repo) ?? await this.sendBackFailingCi(fresh, pr, repo);
      const ci: { rework?: () => unknown; error?: string; pending?: boolean } = sentBack.rework || sentBack.error || sentBack.pending || comments?.blockMerge || this.board.hasReviewHandoff(card.id)
        ? sentBack : await this.autoMerge(repoBoard, fresh, pr, repo, checks);
      if (this.board.getCard(card.id)?.prState === "MERGED") return;
      console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} open checks=${checks}${ci.pending ? " ci-pending" : ""}${ci.rework ? " sending-back" : ""}${ci.error ? ` note=${ci.error.slice(0, 160)}` : ""}`);
      // A refusal of this head stays on the card whatever later polls find, since that head is never tried again.
      this.board.recordPullRequest(card.id, { ...pr, checks, error: ci.error ?? this.refusal(this.board.getCard(card.id) ?? fresh, pr.headRefOid), ciPending: ci.pending || !!ci.rework });
      if (ci.rework) {
        try { await ci.rework(); }
        catch (error) { this.board.recordPullRequestError(card.id, `Topiary could not start a fix run yet: ${error instanceof Error ? error.message : String(error)}. It retries on the next sync, and the failures go to whichever run starts next.`); }
      }
      return;
    }
    if (pr.state === "CLOSED") {
      // The closed PR a card ran again past (`prClosedNumber`) stays unlinked, so Approve opens a new one; reopened and
      // linked again, it counts. Read the card now, not from the start of the sync: a rerun may have begun since.
      const fresh = this.board.getCard(card.id);
      if (fresh?.prClosedNumber === pr.number && fresh.prNumber !== pr.number) return;
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} was closed without merging`);
      this.board.recordPullRequest(card.id, { ...pr, checks });
      this.board.closePullRequestUnmerged(card.id, `Pull request #${pr.number} was closed without merging. Reopen it on GitHub, or run the card again and approve to open a new one.`);
      return;
    }
    this.board.recordPullRequest(card.id, { ...pr, checks });
    const merge = pr.mergeCommit?.oid;
    if (!merge) { this.board.recordPullRequest(card.id, { ...pr, checks, error: "GitHub reports the pull request merged but gave no merge commit" }); return; }
    // The merge must be on origin/main, not just reported by GitHub: local main fast-forwards from there.
    let onMain = false;
    try { onMain = await isAncestor(repoBoard.repo, merge, "refs/remotes/origin/main"); }
    catch { onMain = false; /* The merge commit is not fetched yet. */ }
    if (!onMain) { this.board.recordPullRequest(card.id, { ...pr, checks, error: `Merged on GitHub; waiting for ${merge.slice(0, 12)} to reach origin/main` }); return; }
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged as ${merge.slice(0, 12)}`);
    this.board.recordPullRequestMerge(card.id, pr.headRefOid || merge, merge);
    await this.removeWorktree(repoBoard.repo, card, pr.headRefOid);
    try { await this.onMerged(card.id); }
    catch (error) { console.error(`[sync ${repo}] could not update the cards that depend on ${card.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /**
   * delivery/I5: on a board with Merge automatically on, squash-merges the card's PR once the agent reviewer approved the
   * exact tree at the PR head on the latest attempt, every check it left for a person is ticked, the head is the commit
   * Topiary pushed for that attempt, the card has no local work beyond it, and GitHub reports, live, that the PR still
   * targets main at that head with no conflict, no merge queue and passing combined checks, while main is not paused.
   * The card's own conditions are read again after the last await and the merge starts in the same step, holding the card
   * so no run starts while gh works (runs/I1). A refusal is kept on the card and that head is never tried again.
   */
  private async autoMerge(repoBoard: RepoBoard, card: Card, pr: PullRequest, repo: string, checks: string | null): Promise<{ error?: string }> {
    const head = pr.headRefOid;
    // The PR list's rollup is only a cheap first filter; GitHub's live combined state for the head decides below.
    // A queued PR waits for its queue; Topiary takes it out before it pushes a new attempt.
    if (!head || checks !== "passing" || this.refusal(card, head) || this.board.queuesOf(repo, pr.number).length) return {};
    // The method and the count of ended pushes are fixed before any lookup: a change to either during them is seen below.
    const method = this.board.getBoard(repoBoard.id)?.mergeMethod, pushes = this.github.pushesEnded(repo, pr.headRefName);
    if (!method) return { error: "Topiary does not merge this pull request automatically yet: it could not read how this repository merges pull requests from main's config on GitHub, and retries on the next sync." };
    const short = head.slice(0, 12);
    const first = this.mergeBlocker(repoBoard.id, card.id, pr.number, head, repo);
    if (typeof first === "string" || await this.localBlocker(repoBoard.repo, card.id, head, first.job.approvedTree)) return {};
    /** Keeps Topiary off this head from now on, and puts the reason on the card before a sign-out stops the board. */
    const refuse = (why: string, error?: unknown) => {
      this.board.recordAutoMergeRefusal(card.id, head, why);
      const result = { error: this.refusal(this.board.getCard(card.id)!, head) };
      if (error instanceof GhSignedOutError) { this.board.recordPullRequestError(card.id, result.error!); throw error; }
      return result;
    };
    let live: MergeState;
    try { live = await this.github.mergeState(repo, pr.number); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      console.error(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: could not read its merge state, so it waits: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
    if (live.state === "MERGED") {
      const current = this.board.getCard(card.id);
      if (this.board.getBoard(repoBoard.id)?.remoteUrl === repoBoard.remoteUrl && current?.prNumber === pr.number && current.attempts === first.run.attempt)
        this.board.recordPullRequest(card.id, { ...pr, state: "MERGED", checks });
      return {};
    }
    if (liveBlocks(live, head)) return {};
    // gh would add it to the queue, ignoring --squash, instead of merging it.
    if (live.isMergeQueueEnabled) return { error: `Topiary does not merge this pull request automatically: main requires a merge queue, so a person adds it to the queue.` };
    if (await this.mergingPaused(repoBoard, repo) || await this.localBlocker(repoBoard.repo, card.id, head, first.job.approvedTree)) return {};
    // No await from here to the spawn: whatever the operator changed while GitHub and Git were asked is seen now.
    const last = this.mergeBlocker(repoBoard.id, card.id, pr.number, head, repo);
    if (typeof last === "string") { console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: not merging, since ${last}`); return {}; }
    if (last.job.approvedTree !== first.job.approvedTree) return {};
    const { run, forPerson } = last;
    // A method changed during the lookups was not the one they were made for; the next pass decides with the new one.
    if (this.board.getBoard(repoBoard.id)?.mergeMethod !== method) return {};
    const why = `the agent reviewer approved attempt ${run.attempt} at this exact tree, ${forPerson ? `all ${forPerson} of its checks for a person are ticked` : "it left no checks for a person"}, the head ${short} is the commit Topiary pushed for that attempt, GitHub reported no conflict with main, and the head's combined checks passed`;
    if (method !== "direct") return this.queue(repoBoard, card.id, pr, head, repo, method, why, pushes, first.job.approvedTree);
    if (!this.board.beginAutoMerge(card.id)) return {};
    let after: MergeState;
    try {
      let result: { alreadyMerged: boolean };
      try { result = await this.github.merge(repo, pr.number, head); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: gh pr merge refused: ${message}`);
        return refuse(`GitHub refused it: ${message}`, error);
      }
      if (result.alreadyMerged) {
        this.board.recordPullRequest(card.id, { ...pr, state: "MERGED", checks });
        console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} was already merged by someone else; Topiary claims nothing`);
        return {};
      }
      // gh can still exit 0 without merging: it may queue the PR or turn on deferred merging.
      try { after = await this.github.mergeState(repo, pr.number); }
      catch (error) { return refuse(`gh pr merge exited without error, but Topiary could not read the result back (${error instanceof Error ? error.message : String(error)})`, error); }
      if (after.state === "MERGED") this.board.recordPullRequest(card.id, { ...pr, state: "MERGED", checks });
    } finally { this.board.endAutoMerge(card.id); }
    if (after.state === "MERGED" && (after.mergedBy !== after.viewer || after.mergeParents !== 1)) {
      console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged, but not as Topiary's squash merge (by ${after.mergedBy ?? "unknown"}), so Topiary claims nothing`);
      return {};
    }
    if (after.state !== "MERGED") return refuse(`gh pr merge exited without error, but the pull request is still ${after.state.toLowerCase()}${after.isInMergeQueue ? " and in the merge queue" : after.autoMerge ? " with automatic merging turned on" : ""}`);
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} merged automatically at ${short} (attempt ${run.attempt})`);
    this.board.noteCard(card.id, `Topiary squash-merged pull request #${pr.number} automatically: ${why}`);
    await commentOnPullRequest(this.github, repo, pr.number, `Topiary squash-merged this pull request because **Merge automatically** is on for this board and every condition held: ${why}. No person merged it.`);
    return {};
  }
  /**
   * Automatic merging on a board whose PRs merge through a comment-driven queue: posts the queue's command and lets the
   * queue merge. The card is held so no run starts meanwhile (runs/I1), and the command waits for any push to the PR's
   * branch in progress. With the branch to itself it reads main's checks, the PR's live state and the card's local work
   * again, then, with no await before the comment is recorded, checks that no push ended since the lookups began
   * (`pushes`) and the board's and card's conditions still hold, so the command never follows a head nobody approved.
   * A failed post keeps the queue on record (see `postQueueCommand`) and is not retried automatically.
   */
  private async queue(repoBoard: RepoBoard, cardId: string, pr: PullRequest, head: string, repo: string, method: QueueMethod, why: string, pushes: number, approvedTree: string): Promise<{ error?: string }> {
    const number = pr.number, branch = pr.headRefName, boardId = repoBoard.id;
    if (!this.board.beginAutoMerge(cardId)) return {};
    const command = queueCommands[method].queue;
    try {
      return await this.github.exclusive(repo, branch, async () => {
        if (await this.mergingPaused(repoBoard, repo)) return {};
        let live: MergeState;
        try { live = await this.github.mergeState(repo, number); }
        catch (error) { if (error instanceof GhSignedOutError) throw error; return {}; }
        if (liveBlocks(live, head) || live.isMergeQueueEnabled || await this.localBlocker(repoBoard.repo, cardId, head, approvedTree)) {
          console.log(`[sync ${repo}] card ${cardId.slice(0, 8)} PR #${number}: not queuing, since it changed while Topiary waited to queue it`);
          return {};
        }
        const again = this.mergeBlocker(boardId, cardId, number, head, repo);
        if (this.github.pushesEnded(repo, branch) !== pushes || typeof again === "string" || again.job.approvedTree !== approvedTree ||
          this.board.getBoard(boardId)?.mergeMethod !== method || this.board.queuesOf(repo, number).length) return {};
        try { await postQueueCommand(this.board, this.github, repo, number, method); }
        catch (error) {
          const message = `Topiary could not post ${command} on pull request #${number}: ${error instanceof Error ? error.message : String(error)}. The comment may still have reached GitHub, so Topiary treats the pull request as queued and takes it out before its next push. Press Queue merge on the Pull requests page to queue it.`;
          this.board.noteCard(cardId, message);
          if (error instanceof GhSignedOutError) { this.board.recordPullRequestError(cardId, message); throw error; }
          return { error: message };
        }
        console.log(`[sync ${repo}] card ${cardId.slice(0, 8)} PR #${number} queued automatically with ${command}`);
        this.board.noteCard(cardId, `Topiary queued pull request #${number} automatically with ${command}: ${why}`);
        return {};
      });
    } finally { this.board.endAutoMerge(cardId); }
  }
  /** The card's error for a refusal of `head`, when Topiary has one on record; Topiary never tries that head again. */
  private refusal(card: Card, head: string | undefined): string | undefined {
    if (!head || !card.autoMergeRefusal?.startsWith(`${head} `)) return undefined;
    return `Topiary did not merge this pull request automatically at ${head.slice(0, 12)}: ${card.autoMergeRefusal.slice(head.length + 1)}. It tries again only after it pushes a new commit that meets every condition, so merge this one on GitHub yourself.`;
  }
  /**
   * Why the card's own conditions for an automatic merge of the PR at `head` fail, or the run and review that pass
   * them. Synchronous on purpose: it reads the board fresh, so a merge started in the same step acts on what it read.
   */
  private mergeBlocker(boardId: string, cardId: string, number: number, head: string, repo: string): string | { run: Run; job: AutoReviewJob; forPerson: number } {
    const repoBoard = this.board.getBoard(boardId), card = this.board.getCard(cardId), run = this.board.listRuns(cardId)[0];
    if (!repoBoard?.autoMergeEnabled) return "Merge automatically is off";
    let remote = "";
    try { remote = boardGithubRepo(repoBoard); } catch { /* No GitHub remote. */ }
    if (repoBoard.integration !== "github-pr" || remote.toLowerCase() !== repo.toLowerCase()) return "the board no longer integrates through this repository's pull requests";
    if (card?.status !== "review" || card.prOverrideUrl || card.prNumber !== number) return "the card or its pull request link changed";
    if (run?.status !== "review" || card.prPushedRunId !== run.id) return "its latest attempt is not the one Topiary pushed";
    if (card.prPushedSha !== head) return "the head is not the commit Topiary pushed";
    const job = this.board.getAutoReviewJob(run.id);
    // Positive evidence only: a hand-off a person approved, or a job from before approvals were kept, has no approved tree.
    if (!job || (job.state !== "pull_request" && job.state !== "approved") || job.requeued || job.handoff || !job.approvedTree) return "the agent reviewer has not approved this attempt";
    const forPerson: string[] = job.humanChecks ? JSON.parse(job.humanChecks) : [], ticked = new Set<number>(job.humanChecksTicked ? JSON.parse(job.humanChecksTicked) : []);
    if (forPerson.some((_, index) => !ticked.has(index))) return "a check for a person is not ticked";
    if (this.board.hasRequestedChanges(cardId, run.id) || this.board.hasDraftReviewComments(cardId, run.id)) return "a person is reviewing it";
    return { run, job, forPerson: forPerson.length };
  }
  /** Why Git says the PR head is not the approved tree, or the card holds local work beyond it; undefined when neither. */
  private async localBlocker(repo: string, cardId: string, head: string, approvedTree: string): Promise<string | undefined> {
    try { if (await git(repo, "rev-parse", "--verify", "--quiet", `${head}^{tree}`) !== approvedTree) return "the agent reviewer approved a different tree"; }
    catch { return "the head commit is not fetched"; }
    return this.localWorkBeyond(repo, cardId, head);
  }
  /** Why the card's worktree or local branch holds work that `head` lacks (delivery/I3), or undefined when it holds none. */
  private async localWorkBeyond(repo: string, cardId: string, head: string): Promise<string | undefined> {
    const worktree = join(this.dataDir, "worktrees", cardId);
    try {
      if (existsSync(worktree)) {
        if (await git(worktree, "status", "--porcelain")) return "the card's worktree has uncommitted changes";
        if (!await isAncestor(worktree, "HEAD", head)) return "the card's worktree has commits the pull request lacks";
      }
      let tip = "";
      try { tip = await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/topiary/${cardId}`); } catch { /* No local branch. */ }
      if (tip && !await isAncestor(repo, tip, head)) return `topiary/${cardId} has commits the pull request lacks`;
    } catch (error) { return `the card's local work could not be compared with ${head.slice(0, 12)} (${error instanceof Error ? error.message : String(error)})`; }
    return undefined;
  }
  /**
   * Whether main holds automatic merging back, from main's tip on GitHub, read live. A failing tip pauses the board on
   * that commit, which its banner names. Only a newer tip, one that descends from the failed commit, resumes it once it
   * passes: a rerun that turns the same commit green, a rollback to an older green commit, or a newer commit still
   * running its checks keeps the pause. When GitHub or Git cannot say, nothing merges.
   */
  private async mergingPaused(repoBoard: RepoBoard, repo: string): Promise<boolean> {
    const boardId = repoBoard.id;
    let main: { sha: string; state: string | null };
    try { main = await this.github.mainChecks(repo); }
    catch (error) {
      if (error instanceof GhSignedOutError) throw error;
      console.error(`[sync ${repo}] could not read main's checks, so nothing merges automatically: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    const current = this.board.getBoard(boardId);
    if (current?.remoteUrl !== repoBoard.remoteUrl) return true;
    const paused = current.autoMergePausedSha;
    if (main.state === "FAILURE" || main.state === "ERROR") {
      if (paused !== main.sha) { console.log(`[sync ${repo}] main fails its checks at ${main.sha.slice(0, 12)}; automatic merging pauses`); this.board.setAutoMergePaused(boardId, main.sha); }
      return true;
    }
    let newer = false;
    if (paused && main.state === "SUCCESS" && main.sha !== paused) {
      try { newer = await isAncestor(repoBoard.repo, paused, main.sha); }
      catch { /* main's tip is not fetched yet; the next pass fetches it. */ }
    }
    if (this.board.getBoard(boardId)?.remoteUrl !== repoBoard.remoteUrl) return true;
    if (newer) {
      console.log(`[sync ${repo}] main passes at ${main.sha.slice(0, 12)}; automatic merging resumes`);
      this.board.setAutoMergePaused(boardId, "");
      return false;
    }
    return !!paused;
  }
  /**
   * A comment on the PR that starts with `/topiary`, from someone with write-level access to the
   * repository, goes back to the card's agent as requested changes. So does a submitted review whose summary starts
   * that way, with its inline comments. Each is sent once: `prCommentsSeen` is the time of the newest one handled, and
   * a PR is first read from the moment Topiary first looks at it, so old comments are not replayed. Like CI, the work
   * is only sent when the card worktree is clean and holds the PR head; otherwise a person is already on it, and the
   * request waits (unmoved cursor) until that is so. Unlike a CI fix, the result waits for Approve. Returns undefined
   * when there is nothing to do, so conflict and CI handling carry on.
   */
  private async sendBackComments(card: Card, pr: PullRequest, repo: string): Promise<{ blockMerge?: boolean; error?: string; rework?: () => unknown; pending?: boolean } | undefined> {
    const head = pr.headRefOid;
    if (card.prOverrideUrl || !head) return undefined;
    const waiting = this.board.getCiFeedback(card.id);
    // Sent back, but the run could not start (the board was at its run limit, say): try again.
    if (waiting?.source === "comment") return this.rework ? this.startRework(card) : { blockMerge: true };
    if (waiting) return { blockMerge: true };
    // Reading comments is a courtesy on top of CI and conflict handling: when it fails those still run.
    let comments: PrComment[];
    try { comments = await this.github.prComments(repo, pr.number); }
    catch (error) { console.error(`[sync ${repo}] could not read comments on PR #${pr.number}: ${error instanceof Error ? error.message : String(error)}`); return { blockMerge: true }; }
    if (!card.prCommentsSeen) { this.board.markCommentsSeen(card.id, comments.reduce((max, item) => item.at > max ? item.at : max, new Date().toISOString())); return undefined; }
    const { requests, latest, asked } = topiaryRequests(comments, card.prCommentsSeen);
    if (!latest) return undefined;
    if (!this.rework) return { blockMerge: true };
    // The person is told Topiary read the request at once, even when the card can't take it yet.
    const fresh = new Set(this.board.firstTime(asked.map(item => `react:${item.id}`)));
    for (const item of asked) if (fresh.has(`react:${item.id}`)) await acknowledge(() => this.github.reactToNode(item.id), `${repo}#${pr.number} comment ${item.id}`);
    const worktree = join(this.dataDir, "worktrees", card.id);
    let blocked: string | undefined;
    try {
      if (!existsSync(worktree)) blocked = "the card has no worktree";
      else if (await git(worktree, "rev-parse", "HEAD") !== head) blocked = `the card's worktree is at ${(await git(worktree, "rev-parse", "HEAD")).slice(0, 12)}, not the pull request head ${head.slice(0, 12)}. It holds work that has not been pushed, which waits for Approve in Topiary`;
      else if (await git(worktree, "status", "--porcelain")) blocked = "the card's worktree has uncommitted changes";
    } catch (error) { blocked = `the card's worktree could not be read (${error instanceof Error ? error.message : String(error)})`; }
    if (blocked) {
      console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: a request is waiting: ${blocked}`);
      if (this.board.firstTime([`wait:${card.id}:${latest}`]).length) await commentOnPullRequest(this.github, repo, pr.number, `Topiary read the request above but can't hand it to the card's coding agent yet: ${blocked}. It will be sent on a later sync once the card is clean at the pull request head.`);
      return { blockMerge: true };
    }
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} has ${requests.length} requested change(s) from ${[...new Set(requests.map(item => item.author))].join(", ")}`);
    this.board.recordCommentRequests(card.id, head, JSON.stringify(requests, null, 1), latest);
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `Sent back to the coding agent with ${requests.length === 1 ? "1 requested change" : `${requests.length} requested changes`} from ${[...new Set(requests.map(item => item.author))].join(", ")}. Its changes will wait for the operator's approval before they are pushed here.`);
    return this.startRework(card);
  }
  /**
   * An open PR that GitHub says conflicts with main always goes back to the agent as a conflict-repair run,
   * whatever the files: the agent resolves what is mechanical and changes nothing when a human has to decide, which
   * `pushCiFix` then reports. Its resolution is pushed by `pushCiFix`. An unresolved head is tried once. A new main tip alone
   * does not retry it: on a busy main that re-ran the agent on a conflict it had already left for a person, and re-posted
   * the out-of-rounds notice on every main push. Repairs stop at the loop guards in `conflictRepairRefusal`: only
   * failed repairs count toward the first (see `repairStillConflicts`), so one that resolved its conflict and conflicts
   * again because main moved is repaired again. Returns undefined when there is no conflict to deal with, so CI
   * handling carries on.
   */
  private async sendBackConflict(card: Card, pr: PullRequest, repo: string): Promise<{ error?: string; rework?: () => unknown; pending?: boolean } | undefined> {
    const head = pr.headRefOid;
    if (!this.rework || card.prOverrideUrl || !head || this.board.getCiFeedback(card.id)?.source === "ci") return undefined;
    const worktree = join(this.dataDir, "worktrees", card.id);
    if (!existsSync(worktree)) { console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number}: no card worktree, so no conflict repair from here`); return undefined; }
    let mainTip: string;
    try {
      if (await git(worktree, "rev-parse", "HEAD") !== head || await git(worktree, "status", "--porcelain")) return undefined;
      mainTip = await git(worktree, "rev-parse", "origin/main");
      if (await isAncestor(worktree, mainTip, head)) return undefined;
    } catch { return undefined; }
    if (await this.github.mergeable(repo, pr.number) !== "CONFLICTING") return undefined;
    const key = head, short = head.slice(0, 12);
    const said = (error: string) => ({ error });
    // Keys stored before keying on the head alone were `head:mainTip`.
    const handled = card.conflictRepairKey?.replace(/:[0-9a-f]+(?=!?$)/, "");
    if (handled === key) {
      // Sent back, but the run could not start (the board was at its run limit, say): try again.
      if (this.board.getCiFeedback(card.id)?.source === "conflict" && this.board.getMergeFailure(card.id)) return this.startRework(card, true);
      return said(`The pull request still conflicts with main at ${short} and Topiary's automatic repair did not resolve it. Resolve it in the card worktree, or run the card again.`);
    }
    const refusal = conflictRepairRefusal({ failed: card.conflictRepairFailures, total: card.conflictRepairs });
    // Declined earlier (out of rounds): the reason is already on the card and the PR. A decline from before failed
    // repairs were counted apart lifts here, since its card may now have rounds left.
    if (handled === `${key}!` && refusal) return said(card.prError ?? `The pull request conflicts with main at ${short}; a person needs to resolve it.`);
    // GitHub can still report the previous conflict after main moves. Only queue work if these tips conflict.
    const files: string[] = [];
    let details = "";
    try { await git(worktree, "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", head, mainTip); return undefined; }
    catch (error) {
      if ((error as { exitCode?: unknown }).exitCode !== 1) return undefined;
      // Raw stdout, NUL-delimited: the merged tree's id, then each conflicted path with its real spelling.
      const [, ...paths] = ((error as { stdout?: string }).stdout ?? "").split("\0");
      for (const path of paths) { if (!path) break; files.push(path); }
      details = files.length ? `Conflicting files:\n${files.join("\n")}` : (error as Error).message.replaceAll("\0", "\n");
    }
    if (refusal) {
      this.board.markConflictHandled(card.id, `${key}!`);
      this.board.recordConflictEvents(card.id, files);
      await commentOnPullRequest(this.github, repo, pr.number, `This pull request conflicts with main at ${short}${files.length ? ` in ${files.map(file => `\`${file}\``).join(", ")}` : ""}. Topiary stopped repairing it automatically because ${refusal}. A person needs to resolve it.`);
      return said(`The pull request conflicts with main${files.length ? ` in ${files.join(", ")}` : ""}; ${refusal}, so a person needs to resolve it.`);
    }
    if (this.board.hasReviewHandoff(card.id)) return {};
    this.board.recordConflictRepair(card.id, key, head, files, details || "GitHub reports a conflict with main");
    const { failedConflictRepairs, conflictRepairs } = loopGuards;
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `This pull request conflicts with main at ${short}${files.length ? ` in ${files.map(file => `\`${file}\``).join(", ")}` : ""}. Topiary sent it back to its coding agent to merge main in (automatic conflict repair ${card.conflictRepairs + 1}; it hands the pull request to a person after ${failedConflictRepairs} repairs that don't resolve the conflict, or ${conflictRepairs} in all). The resolution will be pushed here when it's ready.`);
    return this.startRework(card, true);
  }
  /**
   * A PR whose checks failed goes back to the agent with the failures, so it returns to Review only once it has a
   * fix for CI. Each head commit is sent back once, and only when it is what the card worktree holds: newer local
   * work, uncommitted changes, or someone else's push mean a person is already handling it. The fix is pushed by
   * `pushCiFix`. Each step is announced on the PR. After `maxCiReworks` rounds the card stays in Review with the reason.
   */
  private async sendBackFailingCi(card: Card, pr: PullRequest, repo: string): Promise<{ error?: string; rework?: () => unknown; pending?: boolean }> {
    const head = pr.headRefOid, failures = fixableFailures(pr);
    if (!this.rework || card.prOverrideUrl || !head) return {};
    // CI is re-running or went green (a label added, say) before the fix run started: those failures are stale.
    if (!failures.length) { this.board.dropCiFeedback(card.id); return {}; }
    // Repositories often skip CI on drafts, so a draft's red checks (a merge protection waiting on a skipped job,
    // say) are not something a code change can fix. Leave it to the person who marks it ready.
    if (pr.isDraft) return { error: draftCi };
    console.log(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} has failing CI: ${failures.map(check => check.name || check.context || "a check").join(", ").slice(0, 200)} (reworks ${card.ciReworks}/${maxCiReworks})`);
    const limit = `CI is failing after ${maxCiReworks} automatic fix runs. Fix it in the card worktree and run again, or push to the PR yourself.`;
    if (card.ciReworkSha === head) {
      // Sent back, but the fix run could not start (the board was at its run limit, say): try again.
      if (this.board.getCiFeedback(card.id)?.source === "ci") return this.startRework(card);
      if (card.ciReworks >= maxCiReworks) return { error: limit };
      const run = this.board.listRuns(card.id)[0];
      return run?.ciFix && run.status === "review" && card.prPushedRunId === run.id ? { error: ciFixUnchanged(head) } : {};
    }
    // Wait for checks still running, so the agent sees every failure at once, but not forever: a check that never
    // starts (a merge-queue-only check, say) must not hold back a failure that finished 10 minutes ago.
    const running = latestChecks(pr).some(check => unfinished.includes(outcome(check)));
    const settledFor = Date.now() - Math.max(...failures.map(check => Date.parse(check.completedAt ?? "") || 0));
    if (running && settledFor < 10 * 60_000) { console.debug(`[sync ${repo}] card ${card.id.slice(0, 8)} PR #${pr.number} waiting for running checks`); return { pending: true }; }
    const worktree = join(this.dataDir, "worktrees", card.id);
    if (!existsSync(worktree)) return {};
    try {
      if (await git(worktree, "rev-parse", "HEAD") !== head) return {};
      if (await git(worktree, "status", "--porcelain")) return {};
    } catch { return {}; }
    if (card.ciReworks >= maxCiReworks) {
      this.board.markCiHandled(card.id, head);
      await commentOnPullRequest(this.github, repo, pr.number, `CI is still failing at ${head.slice(0, 12)} (${failures.map(checkName).join(", ")}) after ${maxCiReworks} automatic fix runs. Topiary has stopped sending it back; a person needs to take it from here.`);
      return { error: limit };
    }
    const sections: string[] = [];
    for (const check of failures.slice(0, 8)) {
      const jobId = actionsJobId(check);
      let log = "";
      if (jobId) {
        try { log = trimFailedLog(await this.github.failedLog(repo, jobId)); }
        catch (error) { log = `(log unavailable: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)})`; }
      }
      sections.push(`### ${checkName(check) || "check"}: ${outcome(check).toLowerCase()}\n${check.detailsUrl || check.targetUrl || ""}${log ? `\n\n\`\`\`\n${log}\n\`\`\`` : ""}`);
    }
    // A cancelled check (fail-fast stopping the other legs, say) never ran, so it may hide more failures behind these.
    const cancelled = latestChecks(pr).filter(check => outcome(check) === "CANCELLED").map(checkName).filter(Boolean);
    if (cancelled.length) sections.push(`### Not run\nThese checks were cancelled before they finished, so they may hide further failures: ${cancelled.slice(0, 12).join(", ")}. Run the repository's full local verification, not only the checks that failed above, so this round fixes everything.`);
    if (this.board.hasReviewHandoff(card.id)) return {};
    this.board.recordCiFailure(card.id, head, sections.join("\n\n"));
    await updatePullRequestStatus(this.github, this.board, card.id, repo, pr.number, `CI failed at ${head.slice(0, 12)}: ${failures.map(check => `\`${checkName(check) || "check"}\``).join(", ")}. Topiary sent this back to its coding agent with the failure logs (automatic fix run ${card.ciReworks + 1} of ${maxCiReworks}). The fix will be pushed here when it's ready.`);
    return this.startRework(card);
  }
  /**
   * A CI fix run that reached Review is pushed to the PR without waiting for Approve: the operator chose to let
   * CI-only rounds run unattended. It still stops for review comments, and the PR still needs its merge review.
   * A fix run that changed nothing is said once on the PR and left on the card, because the PR comment that sent
   * it back promised a push. Returns true when it pushed.
   */
  private async pushCiFix(card: Card, pr: PullRequest, repo: string): Promise<boolean> {
    const run = this.board.listRuns(card.id)[0];
    if (card.prOverrideUrl || card.status !== "review" || run?.status !== "review" || !run.ciFix || card.prPushedRunId === run.id) return false;
    const worktree = join(this.dataDir, "worktrees", card.id);
    if (this.board.autoReviewHandoff(run.id) !== null) return false;
    let unchanged: boolean;
    try { unchanged = await git(worktree, "rev-parse", "HEAD") === pr.headRefOid && !(await git(worktree, "status", "--porcelain")); }
    catch { return false; }
    if (this.board.hasReviewHandoff(card.id)) return false;
    if (unchanged) {
      // The PR already holds everything this run has, so the run counts as pushed and the card is the operator's turn.
      // No repair commit was published here. Judge the PR head that was handed to the run,
      // not a follow-up someone else may already have pushed and checked out.
      const unchangedHead = card.conflictRepairRunId === run.id ? card.conflictRepairKey : null;
      const failed = await repairStillConflicts(card, run.id, worktree, unchangedHead ?? pr.headRefOid!);
      this.board.recordPullRequestPush(card.id, run.id, null, failed);
      if (failed === false) return false; // Clean against the pinned tip; no human resolution needed.
      const report = (run.report ?? "").trim();
      const what = run.ciFix === 2 ? "conflict with main" : "CI failure";
      await commentOnPullRequest(this.github, repo, pr.number, `The automatic fix run for the ${what} at ${(pr.headRefOid ?? "").slice(0, 12)} made no change, so nothing was pushed. A person needs to ${run.ciFix === 2 ? "resolve the conflict" : "decide whether to rerun the failed checks or fix it by hand"}.${report ? `\n\nThe agent's report:\n\n${report.slice(0, 3000).split("\n").map(line => `> ${line}`).join("\n")}` : ""}`);
      return false;
    }
    if (!this.autoApprove) return false;
    if (this.board.hasRequestedChanges(card.id, run.id) || this.board.hasDraftReviewComments(card.id, run.id) || this.board.getApproval(card.id)) return false;
    try {
      await this.autoApprove(card);
      return true;
    } catch (error) {
      this.board.recordPullRequestError(card.id, `Topiary could not push the CI fix: ${error instanceof Error ? error.message : String(error)}. Review it and Approve to push it yourself.`);
      return true;
    }
  }
  /**
   * The fix run starts once the sync gets to it, and only if the card is still in Review: a card that left Review
   * meanwhile (the operator stopped a fix run, say) is a person's, and any failures it kept wait for the run they start.
   */
  private startRework(card: Card, conflict = false): { rework: () => unknown } {
    const rework = this.rework!;
    return { rework: () => {
      const fresh = this.board.getCard(card.id);
      if (fresh?.status !== "review") return;
      if (this.board.hasReviewHandoff(card.id) && this.board.getCiFeedback(card.id)?.source !== "comment") return;
      if (conflict && (this.board.getCiFeedback(card.id)?.source !== "conflict" || !this.board.getMergeFailure(card.id))) return;
      return rework(fresh); } };
  }
  /**
   * Removes a Done card's worktree and branch. A squash merge leaves the branch unmerged by Git ancestry, so
   * the branch is force-deleted, which is safe only because GitHub confirmed the PR merged and the merged head holds
   * all of the card's local work (delivery/I3). A dirty worktree, or one with commits the merged head lacks, is kept.
   */
  private async removeWorktree(repo: string, card: Card, head: string | undefined): Promise<void> {
    const branch = `topiary/${card.id}`, worktree = join(this.dataDir, "worktrees", card.id);
    const kept = head ? await this.localWorkBeyond(repo, card.id, head) : "GitHub gave no head commit to compare it with";
    if (kept) {
      console.error(`Card ${card.id} is Done, but its worktree and branch were kept: ${kept}`);
      this.board.noteCard(card.id, `Done, but Topiary kept the worktree and branch: ${kept}`);
      return;
    }
    try {
      if (this.wtBin && worktrunkVersion(this.wtBin)) await run(this.wtBin, ["-C", repo, "remove", branch, "--yes", "--foreground", "--force-delete"], repo, 120_000);
      else {
        if (existsSync(worktree)) await git(repo, "worktree", "remove", worktree);
        await git(repo, "branch", "-D", branch);
      }
    } catch (error) {
      console.error(`Card ${card.id} is Done, but its worktree was kept: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

