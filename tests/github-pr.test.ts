import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { Integration, PushHookError, type CommitHookError } from "../server/integration.js";
import { Readiness } from "../server/readiness.js";
import { AutoReview } from "../server/auto-review.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { GitHub, GitHubSync, topiaryRequests, checksState, detectGithubIntegration, fastForwardMain, fixableFailures, linkedPullRequest, maxCiReworks, trimFailedLog, PullRequestGoneError, PushHeld, type PullRequest, type SyncPushTarget } from "../server/github.js";
import { githubRepo, parsePullRequestUrl } from "../server/github-url.js";
import { worktrunkVersion } from "../server/platform.js";
import { diffSummary, draftPrompt, draftPullRequest, maxDraftPatchChars, readPullRequestRules, type PullRequestRules } from "../server/pr-draft.js";
import type { Card, Run } from "../server/board.js";
import { semanticTitleProblem } from "../src/pr-title.js";
import { addWebhookSecret } from "../server/secrets.js";

// A local bare repository plays origin and a fake `gh` on PATH plays GitHub. The fake keeps its pull requests
// in prs.json, logs each call to calls.log, fails every call but --version while auth-fail exists, and fails the batched
// `pr list` (no --head) with GitHub's 504 while list-fail exists. `gh api` answers main's rulesets from rules.json
// (none by default) and its branch protection from protection.json (unprotected by default). Like GitHub, \`pr view\`
// reports an open PR's head as its branch's tip on origin (the bare repository named in the origin file).
const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.FAKE_GH_DIR, args = process.argv.slice(2), file = path.join(dir, "prs.json");
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(args) + "\\n");
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const flag = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
// Like gh, return only the fields asked for with --json.
const pick = pr => flag("--json") ? Object.fromEntries(flag("--json").split(",").filter(key => key in pr).map(key => [key, pr[key]])) : pr;
if (args[0] === "--version") { console.log("gh version 2.99.0 (fake)"); process.exit(0); }
if (fs.existsSync(path.join(dir, "auth-fail"))) { console.error("You are not logged into any GitHub hosts. To log in, run: gh auth login"); process.exit(1); }
if (args[0] === "auth" && args[1] === "status") { console.log("Logged in to github.com"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  const head = flag("--head");
  if (!head && fs.existsSync(path.join(dir, "list-fail"))) { console.error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"); process.exit(1); }
  console.log(JSON.stringify(prs.filter(pr => !head || pr.headRefName === head).reverse().map(pick)));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  const pr = prs.find(item => item.number === Number(args[2]));
  if (!pr) { console.error("GraphQL: Could not resolve to a PullRequest with the number of " + args[2] + "."); process.exit(1); }
  if (pr.state === "OPEN" && fs.existsSync(path.join(dir, "origin"))) {
    try { pr.headRefOid = require("node:child_process").execFileSync("git", ["-C", fs.readFileSync(path.join(dir, "origin"), "utf8"), "rev-parse", "--verify", "--quiet", "refs/heads/" + pr.headRefName], { encoding: "utf8" }).trim(); }
    catch { /* No such branch: keep what was set. */ }
  }
  console.log(JSON.stringify(pick(pr))); process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  if (fs.existsSync(path.join(dir, "create-error"))) { process.stderr.write(fs.readFileSync(path.join(dir, "create-error"), "utf8")); process.exit(1); }
  const number = 100 + prs.length, url = "https://github.com/" + flag("--repo") + "/pull/" + number;
  prs.push({ number, url, state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: flag("--head"), headRefOid: "", statusCheckRollup: [],
    title: flag("--title"), body: flag("--body"), base: flag("--base"), isDraft: args.includes("--draft") });
  fs.writeFileSync(file, JSON.stringify(prs));
  console.log(url); process.exit(0);
}
if (args[0] === "pr" && args[1] === "ready") {
  const pr = prs.find(item => item.number === Number(args[2]));
  if (pr) pr.isDraft = args.includes("--undo");
  // close-on-undo: the PR closes as it turns into a draft, as if someone closed it at that moment.
  if (pr && args.includes("--undo") && fs.existsSync(path.join(dir, "close-on-undo"))) pr.state = "CLOSED";
  fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0);
}
if (args[0] === "pr" && args[1] === "comment") {
  if (fs.existsSync(path.join(dir, "comment-error"))) { console.error("comment failed"); process.exit(1); }
  fs.appendFileSync(path.join(dir, "comments.log"), JSON.stringify({ number: Number(args[2]), body: flag("--body") }) + "\\n");
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  const log = path.join(dir, "job-" + flag("--job") + ".log");
  if (!fs.existsSync(log)) { console.error("job not found"); process.exit(1); }
  process.stdout.write(fs.readFileSync(log, "utf8")); process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  const file = path.join(dir, "pr-comments.json");
  console.log(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: [] }, reviews: { nodes: [] } } } } }));
  process.exit(0);
}
if (args[0] === "api") {
  const read = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : undefined;
  if (args[1].endsWith("/rules/branches/main")) { console.log(read("rules.json") ?? "[]"); process.exit(0); }
  if (args[1].endsWith("/branches/main/protection")) {
    const protection = read("protection.json");
    if (protection) { console.log(protection); process.exit(0); }
    console.log(JSON.stringify({ message: "Branch not protected", status: "404" })); console.error("gh: Branch not protected (HTTP 404)"); process.exit(1);
  }
}
console.error("fake gh: unsupported " + args.join(" ")); process.exit(2);
`;

const commitArgs = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm"];
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture(wtBin?: string, integration: "github-pr" | "default" = "github-pr") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-github-"));
  const bin = join(dir, "bin"), ghDir = join(dir, "gh"), origin = join(dir, "origin.git"), repo = join(dir, "repo"), upstream = join(dir, "upstream"), data = join(dir, "data");
  mkdirSync(bin); mkdirSync(ghDir);
  writeFileSync(join(bin, "gh"), fakeGh); chmodSync(join(bin, "gh"), 0o755);
  const fakePi = join(dir, "pi-fake");
  writeFileSync(fakePi, `#!/bin/sh\necho "feature from $(basename "$PWD")" > feature.txt\nprintf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Added feature.txt"}}' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fakePi, 0o755);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, upstream], { stdio: "ignore" });
  git(upstream, "checkout", "-q", "-b", "main");
  writeFileSync(join(upstream, "README.md"), "fixture\n");
  git(upstream, "add", "README.md"); git(upstream, ...commitArgs, "initial"); git(upstream, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath}`;
  process.env.FAKE_GH_DIR = ghDir;
  writeFileSync(join(ghDir, "origin"), origin);
  const board = new Board(join(dir, "board.sqlite"));
  const repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, false);
  board.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
  if (integration === "github-pr") board.setIntegration(repoBoard.id, "github-pr");
  const github = new GitHub("gh");
  const sync = new GitHubSync(board, data, github, wtBin);
  const prs = () => (existsSync(join(ghDir, "prs.json")) ? JSON.parse(readFileSync(join(ghDir, "prs.json"), "utf8")) : []) as (PullRequest & { title: string; body: string; base: string })[];
  const setPrs = (value: unknown[]) => writeFileSync(join(ghDir, "prs.json"), JSON.stringify(value));
  const comments = () => existsSync(join(ghDir, "comments.log")) ? readFileSync(join(ghDir, "comments.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { number: number; body: string }) : [];
  const calls = () => existsSync(join(ghDir, "calls.log")) ? readFileSync(join(ghDir, "calls.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) : [];
  /** Lands a commit on origin/main from another clone, as other merged work would. */
  const landUpstream = (name: string) => {
    git(upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(upstream, name), `${name}\n`); git(upstream, "add", name); git(upstream, ...commitArgs, `land ${name}`); git(upstream, "push", "-q", "origin", "main");
    return git(upstream, "rev-parse", "HEAD");
  };
  /** Squash-merges a pushed branch on "GitHub": one new commit on origin/main, not a descendant of the branch. */
  const squashMerge = (branch: string) => {
    git(upstream, "pull", "-q", "--ff-only", "origin", "main");
    git(upstream, "fetch", "-q", "origin", branch);
    git(upstream, "merge", "-q", "--squash", "FETCH_HEAD"); git(upstream, ...commitArgs, `squash ${branch}`); git(upstream, "push", "-q", "origin", "main");
    return git(upstream, "rev-parse", "HEAD");
  };
  const cleanup = () => { board.close(); process.env.PATH = previousPath; delete process.env.FAKE_GH_DIR; rmSync(dir, { recursive: true, force: true }); };
  return { dir, ghDir, origin, repo, upstream, data, fakePi, board, repoBoard, github, sync, prs, setPrs, calls, comments, landUpstream, squashMerge, cleanup };
}
type Fixture = ReturnType<typeof fixture>;

async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Runs the fake Pi on a new card so it reaches Review with an uncommitted feature.txt. */
async function reviewedCard(f: Fixture, title = "Add feature") {
  const card = f.board.createCard({ title, body: "Card body text.", repo: f.repo });
  f.board.setStatus(card.id, "ready");
  const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
  await waitFor(() => f.board.getRun(run.id)?.status !== "running");
  assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
  return f.board.getCard(card.id)!;
}

async function approve(f: Fixture, cardId: string) {
  const card = f.board.getCard(cardId)!;
  const integration = new Integration(f.board, f.data);
  return integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
}

/** The sync's push as the server wires it: a CI fix as it is, or with findings an attempt nobody approved, as a draft. */
const serverPush = (f: Fixture, integration: Integration) => (card: Card, target: SyncPushTarget, findings?: string) =>
  integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, findings === undefined ? "ci-fix" : "attempt", undefined, findings, target);

const externalRow = (f: Fixture, cardId: string) => {
  const db = new DatabaseSync(join(f.dir, "board.sqlite"));
  try { return db.prepare("SELECT runId, candidate, mergeCommit, integratedAt FROM external_integrations WHERE cardId=?").get(cardId) as { mergeCommit: string; candidate: string } | undefined; }
  finally { db.close(); }
};

test("GitHub remotes and pull request links parse without the network", () => {
  assert.equal(githubRepo("https://github.com/acme/widgets"), "acme/widgets");
  assert.equal(githubRepo("git@github.com:acme/widgets.git"), "acme/widgets");
  assert.equal(githubRepo("https://gitlab.com/acme/widgets"), undefined);
  assert.deepEqual(parsePullRequestUrl("https://github.com/acme/widgets/pull/42"), { repo: "acme/widgets", number: 42 });
  assert.equal(parsePullRequestUrl("https://github.com/acme/widgets/issues/42"), undefined);
  assert.equal(checksState({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }] } as PullRequest), "pending");
  assert.equal(checksState({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }] } as PullRequest), "failing");
  assert.equal(checksState({ statusCheckRollup: [{ state: "SUCCESS" }] } as PullRequest), "passing");
});

test("github-pr needs a GitHub remote, and the remote stays GitHub while the mode is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-github-"));
  try {
    execFileSync("git", ["init", "-q", join(dir, "repo")]);
    const board = new Board(join(dir, "board.sqlite"));
    const repoBoard = board.addRepo(join(dir, "repo"));
    assert.equal(repoBoard.integration, "local");
    assert.throws(() => board.setIntegration(repoBoard.id, "github-pr"), /GitHub repository link/);
    board.setRemoteUrl(repoBoard.id, "https://gitlab.com/acme/widgets");
    assert.throws(() => board.setIntegration(repoBoard.id, "github-pr"), /GitHub repository link/);
    board.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
    assert.equal(board.setIntegration(repoBoard.id, "github-pr").integration, "github-pr");
    assert.throws(() => board.setRemoteUrl(repoBoard.id, "https://gitlab.com/acme/widgets"), /must stay/);
    assert.throws(() => board.setIntegration(repoBoard.id, "svn"), /local or github-pr/);
    board.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a card's PR is found by its topiary/<id> branch, and an attached PR link overrides the lookup", async () => {
  const f = fixture();
  try {
    const card = f.board.createCard({ title: "Lookup", body: "", repo: f.repo });
    f.setPrs([
      { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "CLOSED", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}` },
      { number: 8, url: "https://github.com/acme/widgets/pull/8", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: `topiary/${card.id}` },
      { number: 9, url: "https://github.com/acme/widgets/pull/9", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: "feature/custom-name" },
    ]);
    assert.equal((await linkedPullRequest(f.github, "acme/widgets", card))?.number, 8, "the newest PR from the branch");
    assert.deepEqual(f.calls().at(-1)?.slice(0, 6), ["pr", "list", "--repo", "acme/widgets", "--head", `topiary/${card.id}`]);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://example.com/pull/9"), /must look like/);
    assert.throws(() => f.board.setPullRequestOverride(card.id, "https://github.com/other/repo/pull/9"), /this board's remote is acme\/widgets/);
    const linked = f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/9");
    assert.equal(linked.prNumber, 9);
    assert.equal(linked.prUrl, "https://github.com/acme/widgets/pull/9");
    assert.equal((await linkedPullRequest(f.github, "acme/widgets", linked))?.headRefName, "feature/custom-name");
    assert.deepEqual(f.calls().at(-1)?.slice(0, 3), ["pr", "view", "9"]);
    const cleared = f.board.setPullRequestOverride(card.id, "");
    assert.equal(cleared.prOverrideUrl, null);
    assert.equal((await linkedPullRequest(f.github, "acme/widgets", cleared))?.number, 8);
  } finally { f.cleanup(); }
});

test("github-pr: a draft opened for a reviewer handoff carries the findings in its body, and stays the person's turn", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0];
    f.board.recordChangedFiles(run.id, 1);
    f.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,details,handoff,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','x','The agent reviewer left this for a person:\n\nProduct call','')").run(card.id, run.id);
    writeFileSync(join(f.ghDir, "comment-error"), "");
    const integration = new Integration(f.board, f.data);
    const opened = await integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "auto-pull-request", undefined, f.board.autoReviewHandoff(run.id)!);
    assert.match(f.prs()[0].body, /Product call/, "findings are in the body, so a failed comment cannot lose them");
    assert.equal((f.prs()[0] as { isDraft?: boolean }).isDraft, true);
    assert.equal(opened.prState, "OPEN");
    const current = f.board.getCard(card.id)!;
    assert.equal(current.reviewWait, null, "the card is not waiting on GitHub: a person decides");
    assert.equal(current.reviewAction, "needs_you", "the reviewer handed it to a person");
    // Approving the draft makes it ready and clears the handoff wait.
    await integration.openPullRequest(current, integration.review(current).fingerprint, f.github);
    assert.equal((f.prs()[0] as { isDraft?: boolean }).isDraft, false, "GitHub shows it ready for review");
    assert.equal(f.board.autoReviewHandoff(run.id), null);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
  } finally { f.cleanup(); }
});

test("github-pr: findings for an already open pull request that fail to post are kept and delivered by a later sync", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const run = f.board.listRuns(card.id)[0];
    const integration = new Integration(f.board, f.data);
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
    f.board.sqlite.prepare("INSERT INTO auto_review_jobs(cardId,runId,state,startedAt,details,handoff,changes) VALUES (?,?,'needs_human','2020-01-01T00:00:00.000Z','x','Findings to post','')").run(card.id, run.id);
    writeFileSync(join(f.ghDir, "comment-error"), "");
    const again = f.board.getCard(card.id)!;
    await integration.openPullRequest(again, integration.review(again).fingerprint, f.github, undefined, "auto-pull-request", undefined, "Findings to post");
    assert.equal(f.comments().some(item => /Findings to post/.test(item.body)), false);
    await f.sync.tick(true);
    assert.equal(f.comments().some(item => /Findings to post/.test(item.body)), false, "still failing, still pending");
    rmSync(join(f.ghDir, "comment-error"));
    await f.sync.tick(true);
    assert.equal(f.comments().filter(item => /Findings to post/.test(item.body)).length, 1);
    await f.sync.tick(true);
    assert.equal(f.comments().filter(item => /Findings to post/.test(item.body)).length, 1, "delivered once");
  } finally { f.cleanup(); }
});

test("github-pr: a PR is counted for telemetry when it is created, not when an open one is updated", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    const delivered: string[] = [];
    integration.onDelivered = kind => { delivered.push(kind); };
    await integration.openPullRequest(card, integration.review(card).fingerprint, f.github);
    assert.deepEqual(delivered, ["pr"]);
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.deepEqual(delivered, ["pr"], "the second push reuses the open PR");
  } finally { f.cleanup(); }
});

test("github-pr: Approve catches up with commits someone pushed to the PR branch, and refuses to overwrite them", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const branch = `topiary/${card.id}`;
    await approve(f, card.id);
    const commentsAfterFirstPush = f.comments().length;
    /** Pushes a commit onto the PR branch from another clone, as merging main into the PR on GitHub would. */
    const pushToPr = (name: string) => {
      git(f.upstream, "fetch", "-q", "origin", branch);
      git(f.upstream, "checkout", "-q", "-B", branch, "FETCH_HEAD");
      writeFileSync(join(f.upstream, name), `${name}\n`); git(f.upstream, "add", name); git(f.upstream, ...commitArgs, `someone else's ${name}`);
      git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      git(f.upstream, "checkout", "-q", "main");
      return git(f.upstream, "rev-parse", branch);
    };

    // Origin is ahead and the card has nothing new: no push, the worktree fast-forwards, no "Topiary pushed" comment.
    const theirs = pushToPr("theirs.txt");
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "origin's branch is untouched");
    assert.equal(git(worktree, "rev-parse", "HEAD"), theirs, "the card worktree caught up with origin");
    assert.equal(f.comments().length, commentsAfterFirstPush, "nothing pushed, nothing announced");

    // Both sides moved: origin's commit is merged in, nothing is pushed, and the merged result needs a new approval.
    const again = pushToPr("again.txt");
    writeFileSync(join(worktree, "ours.txt"), "ours\n");
    await assert.rejects(approve(f, card.id), new RegExp(`Merged 1 commit from origin/${branch} into the card worktree.*Nothing was pushed`));
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), again, "origin keeps its commit");
    assert.equal(git(worktree, "rev-list", "--count", "--merges", `${again}..HEAD`), "1");
    git(worktree, "merge-base", "--is-ancestor", again, "HEAD");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), git(worktree, "rev-parse", "HEAD"), "the merged result fast-forwards origin on the next approval");
  } finally { f.cleanup(); }
});

test("github-pr: a card starts from origin/main, Approve pushes and opens a PR, and the card is Done only once the merge is on origin/main", async () => {
  const f = fixture();
  try {
    // Origin moved since the clone; local main is stale until the next sync.
    const staleMain = git(f.repo, "rev-parse", "main");
    const upstreamTip = f.landUpstream("other.txt");
    assert.notEqual(staleMain, upstreamTip);
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    assert.equal(git(worktree, "rev-parse", "HEAD"), upstreamTip, "the worktree starts at the fetched origin/main, not stale HEAD");

    // Local-merge approval is refused on this board; Approve opens a PR instead.
    const integration = new Integration(f.board, f.data);
    assert.equal(card.reviewWait, null, "an unpushed run needs your Approve");
    assert.throws(() => integration.approve(card, integration.review(card).fingerprint), /GitHub pull requests/);
    const approved = await approve(f, card.id);
    assert.equal(approved.status, "review");
    assert.equal(approved.prNumber, 100);
    assert.equal(approved.prUrl, "https://github.com/acme/widgets/pull/100");
    const [pr] = f.prs();
    assert.equal(pr.title, "Add feature");
    assert.equal(pr.base, "main");
    assert.match(pr.body, /^Card body text\./);
    assert.match(pr.body, /Run summary[\s\S]*Added feature\.txt/);
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.equal(pushed, git(worktree, "rev-parse", "HEAD"), "the reviewed work was committed and pushed");
    assert.equal(git(f.repo, "rev-parse", "main"), staleMain, "nothing merged into local main");
    assert.equal(git(f.repo, "rev-list", "--count", `origin/main..${pushed}`), "1", "one card commit on top of the fetched origin/main");

    // Open: stays in Review with the PR number and checks state; local main catches up with origin.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "");
    let current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.prState, "OPEN");
    assert.equal(current.prChecks, "pending");
    assert.equal(current.reviewWait, "github", "a pushed PR waiting on CI is not your turn");
    assert.deepEqual(f.board.cardCounts()[f.repo], { reviewWaiting: 1 });
    assert.equal(git(f.repo, "rev-parse", "main"), upstreamTip, "local main fast-forwarded to origin/main");
    const listCalls = f.calls().filter(call => call[0] === "pr" && call[1] === "list" && !call.includes("--head"));
    assert.equal(listCalls.length, 1, "one batched gh pr list per board per tick");

    // Merged on GitHub, but the merge commit is not on origin/main yet: stay in Review.
    const elsewhere = join(f.dir, "elsewhere");
    execFileSync("git", ["clone", "-q", f.origin, elsewhere], { stdio: "ignore" });
    writeFileSync(join(elsewhere, "x.txt"), "x\n"); git(elsewhere, "add", "x.txt"); git(elsewhere, ...commitArgs, "unpublished");
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: git(elsewhere, "rev-parse", "HEAD") }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.match(current.prError ?? "", /waiting for .* to reach origin\/main/);
    assert.equal(current.reviewWait, "github");
    assert.equal(externalRow(f, card.id), undefined);

    // Squash-merged and on origin/main: Done, recorded, main fast-forwarded, worktree and branch removed.
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.equal(current.status, "done");
    assert.equal(current.prState, "MERGED");
    assert.deepEqual({ ...externalRow(f, card.id) }, { ...externalRow(f, card.id), candidate: pushed, mergeCommit: merge });
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
    assert.equal(readFileSync(join(f.repo, "feature.txt"), "utf8"), `feature from ${card.id}\n`);
    assert.equal(existsSync(worktree), false, "the Done card's worktree was removed");
    assert.equal(git(f.repo, "branch", "--list", `topiary/${card.id}`), "", "the squash-merged branch was force-deleted after GitHub confirmed the merge");
  } finally { f.cleanup(); }
});

test("github-pr: when a PR merges, a Review card that depends on it is brought up to date with origin/main", async () => {
  const f = fixture();
  try {
    const parent = await reviewedCard(f, "Parent");
    // The dependent was cut from origin/main before the parent merged and holds uncommitted work, as runs leave it.
    const child = f.board.createCard({ title: "Child", body: "", repo: f.repo });
    f.board.setStatus(child.id, "ready");
    const run = f.board.claim(child.id), worktree = join(f.data, "worktrees", child.id);
    git(f.repo, "worktree", "add", "-qb", `topiary/${child.id}`, worktree, "origin/main");
    f.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "child.txt"), "child\n");
    f.board.finish(run.id, "review");
    f.board.addDependency(child.id, parent.id);
    const integration = new Integration(f.board, f.data);
    f.sync.onMerged = id => integration.updateDependents(id);

    await approve(f, parent.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${parent.id}`);
    const merge = f.squashMerge(`topiary/${parent.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);

    assert.equal(f.board.getCard(parent.id)!.status, "done");
    assert.equal(git(worktree, "rev-parse", "HEAD"), merge, "the dependent's branch moved to the new origin/main");
    assert.equal(readFileSync(join(worktree, "feature.txt"), "utf8"), `feature from ${parent.id}\n`);
    assert.equal(git(worktree, "status", "--porcelain"), "?? child.txt", "its own work is still uncommitted");
    assert.equal(f.board.getCard(child.id)!.status, "review");
    assert.match(f.board.listCardEvents(child.id).at(-1)?.reason ?? "", /Brought up to date with origin\/main \([0-9a-f]{12}\) after "Parent" merged/);
  } finally { f.cleanup(); }
});

test("github-pr: an approval during which a parent merged does not open the PR until the updated card is reviewed again", async () => {
  const f = fixture();
  const log = join(f.dir, "reviews.log"), release = join(f.dir, "release"), piBin = join(f.dir, "fake-reviewer");
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  // The fake reviewer records whether the parent's feature.txt is in the tree it reviews, then waits to be released.
  writeFileSync(piBin, `#!/bin/sh\nif [ -f feature.txt ]; then echo with-parent >> '${log}'; else echo without-parent >> '${log}'; fi\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(piBin, 0o755);
  try {
    // The parent reaches Review before auto-review is on, so only the child is reviewed.
    const parent = await reviewedCard(f, "Parent");
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The child's run must finish after auto-review was enabled. */ }
    const child = f.board.createCard({ title: "Child", body: "", repo: f.repo });
    f.board.setStatus(child.id, "ready");
    const run = f.board.claim(child.id), worktree = join(f.data, "worktrees", child.id);
    git(f.repo, "worktree", "add", "-qb", `topiary/${child.id}`, worktree, "origin/main");
    f.board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "child.txt"), "child\n");
    f.board.finish(run.id, "review");
    f.board.addDependency(child.id, parent.id);
    const integration = new Integration(f.board, f.data);
    f.sync.onMerged = id => integration.updateDependents(id);
    const auto = new AutoReview(f.board, integration, piBin, undefined, (card, fingerprint) => integration.openPullRequest(card, fingerprint, f.github, undefined, "agent-review"));

    const first = auto.tick();
    await waitFor(() => existsSync(log));
    await approve(f, parent.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${parent.id}`);
    const merge = f.squashMerge(`topiary/${parent.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: pushed }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(parent.id)!.status, "done");
    assert.equal(f.board.hasDeferredDependentUpdate(child.id), true, "the child's update waits for its review");

    writeFileSync(release, "");
    await first;
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "approved");
    assert.match(f.board.getAutoReviewJob(run.id)?.details ?? "", /reviews it again before opening the pull request/);
    assert.deepEqual(f.prs().map(item => item.headRefName), [`topiary/${parent.id}`], "the first verdict opened no pull request");

    await auto.tick();
    assert.equal(git(worktree, "rev-parse", "HEAD~"), merge, "the child was brought up to date with origin/main, then committed for its PR");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["without-parent", "with-parent"], "the second review saw the parent's changes");
    assert.equal(f.board.getAutoReviewJob(run.id)?.state, "pull_request");
    assert.deepEqual(f.prs().map(item => item.headRefName), [`topiary/${parent.id}`, `topiary/${child.id}`]);
  } finally { f.cleanup(); }
});

// Shaped like silkcx/silk-remix: amannn/action-semantic-pull-request with types and scopes, and a template with
// Staging QA and Screenshots sections that a separate workflow checks.
const semanticWorkflow = `name: Semantic PR Title
on:
  pull_request:
    types: [opened, edited]
jobs:
  semantic-pr:
    runs-on: ubuntu-latest
    steps:
      - uses: amannn/action-semantic-pull-request@48f256284bd46cdaab1048c3721360e808335d50 # v6
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        with:
          types: |
            feat
            fix
            chore
          # Dependabot's own scopes must be allowed too.
          scopes: |
            web
            api
            deps
      - name: Unrelated
        with:
          scopes: |
            nope
`;
const prTemplate = "Summary\n\n- What changed and why?\n\n## Staging QA\n\n- Action: <action on staging>\n\n## Screenshots / Demos\n\n- Before: <URL>\n- After: <URL>\n";

/** Lands the repository's PR rules on origin/main before the card starts, so its worktree has them. */
function landPullRequestRules(f: Fixture) {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(join(f.upstream, ".github", "workflows"), { recursive: true });
  writeFileSync(join(f.upstream, ".github", "workflows", "semantic-pr.yml"), semanticWorkflow);
  writeFileSync(join(f.upstream, ".github", "PULL_REQUEST_TEMPLATE.md"), prTemplate);
  git(f.upstream, "add", ".github"); git(f.upstream, ...commitArgs, "pr rules"); git(f.upstream, "push", "-q", "origin", "main");
}

/** A tool-free Pi stand-in that records its arguments and replies with one JSON draft. */
function fakeDrafter(f: Fixture, reply: string) {
  const path = join(f.dir, "pi-drafter"), event = (value: unknown) => JSON.stringify(value).replace(/'/g, "'\\''");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(f.dir, "drafter-args")}"\nprintf '%s\\n' '${event({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } })}' '${event({ type: "agent_settled", aborted: false })}'\n`);
  chmodSync(path, 0o755);
  return { path, args: () => readFileSync(join(f.dir, "drafter-args"), "utf8") };
}

async function draftFor(f: Fixture, cardId: string, piBin: string) {
  const card = f.board.getCard(cardId)!, run = f.board.listRuns(cardId)[0];
  const patch = new Integration(f.board, f.data).review(card).files.map(file => file.patch).join("\n");
  return draftPullRequest({ card, run, worktree: run.worktree!, patch, piBin, models: [] });
}

test("semantic PR rules: read from the workflow step's own types and scopes, and titles are checked against them", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-rules-"));
  try {
    assert.deepEqual(readPullRequestRules(dir), { template: null, semantic: null });
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "semantic-pr.yml"), semanticWorkflow);
    writeFileSync(join(dir, ".github", "pull_request_template.md"), prTemplate);
    const rules = readPullRequestRules(dir);
    assert.deepEqual(rules.semantic, { types: ["feat", "fix", "chore"], scopes: ["web", "api", "deps"], requireScope: false, source: ".github/workflows/semantic-pr.yml" });
    assert.deepEqual(rules.template, { path: ".github/pull_request_template.md", text: prTemplate });
    const semantic = rules.semantic!;
    assert.equal(semanticTitleProblem("feat(web): add the inbox filter", semantic), "");
    assert.equal(semanticTitleProblem("fix: handle empty lists", semantic), "");
    assert.equal(semanticTitleProblem("feat(web,api)!: drop v1", semantic), "");
    assert.match(semanticTitleProblem("Add feature", semantic), /must look like "type\(scope\): subject/);
    assert.match(semanticTitleProblem("docs(web): readme", semantic), /Unknown type "docs"; use one of feat, fix, chore/);
    assert.match(semanticTitleProblem("feat(mobile): app", semantic), /Unknown scope "mobile"; use one of web, api, deps/);
    assert.match(semanticTitleProblem("feat: x", { ...semantic, requireScope: true }), /scope is required/);
    // Without a types list the action's defaults apply.
    writeFileSync(join(dir, ".github", "workflows", "semantic-pr.yml"), "steps:\n  - uses: amannn/action-semantic-pull-request@v6\n");
    assert.ok(readPullRequestRules(dir).semantic!.types.includes("refactor"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("github-pr: with a PR template and a semantic-PR check, Approve drafts from them, refuses a bad title before pushing, and opens the edited PR", async () => {
  const f = fixture();
  try {
    landPullRequestRules(f);
    const card = await reviewedCard(f, "Add feature");
    const drafter = fakeDrafter(f, JSON.stringify({ title: "feat(web): add feature file", body: "Summary\n\n- Adds feature.txt.\n\n## Staging QA\n\nNo manual step: test fixture\n\n## Screenshots / Demos\n\nNo screenshots: nonvisual fixture file" }));
    const draft = await draftFor(f, card.id, drafter.path);
    assert.equal(draft.source, "agent");
    assert.equal(draft.title, "feat(web): add feature file");
    assert.match(draft.body, /## Staging QA[\s\S]*## Screenshots/);
    assert.equal(draft.problem, "");
    assert.equal(draft.templatePath, ".github/PULL_REQUEST_TEMPLATE.md");
    assert.deepEqual(draft.semantic?.scopes, ["web", "api", "deps"]);
    const args = drafter.args();
    for (const flag of ["--no-tools", "--no-skills", "--no-context-files"]) assert.ok(args.includes(`${flag}\n`), flag);
    assert.match(args, /--thinking\nlow\n/, "one fast turn, no extended thinking");
    assert.match(args, /type one of feat, fix, chore and scope, if any, one of web, api, deps/);
    assert.match(args, /<template>\nSummary[\s\S]*## Staging QA/);
    assert.match(args, /<card-title>\nAdd feature\n<\/card-title>/);
    assert.match(args, /\+feature from/, "the diff is in the prompt");

    // A title that fails the check, from the card or the dialog, is refused before anything is committed or pushed.
    const integration = new Integration(f.board, f.data);
    const fingerprint = integration.review(f.board.getCard(card.id)!).fingerprint;
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /title "Add feature" would fail \.github\/workflows\/semantic-pr\.yml: Title must look like/);
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "feat(mobile): x", body: "b" }), /Unknown scope "mobile"/);
    assert.throws(() => git(f.origin, "rev-parse", "--verify", "-q", `refs/heads/topiary/${card.id}`));
    assert.equal(git(join(f.data, "worktrees", card.id), "status", "--porcelain"), "?? feature.txt", "the reviewed work is still uncommitted");

    // The operator's edited draft becomes the PR, with Topiary's footer appended.
    const approved = await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "fix(api): add feature file", body: `${draft.body}\n\nEdited.` });
    assert.equal(approved.prNumber, 100);
    const [pr] = f.prs();
    assert.equal(pr.title, "fix(api): add feature file");
    assert.match(pr.body, /^Summary\n\n- Adds feature\.txt\.[\s\S]*No screenshots: nonvisual fixture file\n\nEdited\.\n\n---\n\nOpened by Topiary for card `[\w-]+`\.\n\n<details><summary>Run summary/);

    // An agent failure still gives the operator the template and the reason, and flags the card title.
    const broken = await draftFor(f, card.id, join(f.dir, "no-such-pi"));
    assert.equal(broken.source, "card");
    assert.equal(broken.body, prTemplate.trim());
    assert.match(broken.problem, /ENOENT[\s\S]*Title must look like/);
    const fenced = await draftFor(f, card.id, fakeDrafter(f, "not json").path);
    assert.match(fenced.problem, /reply was not JSON/);
    // A drafter that reads a skill file first sends a tool-call message before its reply; only the last one is the draft.
    const reading = join(f.dir, "pi-reading"), line = (value: unknown) => JSON.stringify(value).replace(/'/g, "'\\''");
    const reply = JSON.stringify({ title: "feat(web): add feature file", body: "Summary\n\n- Adds feature.txt." });
    writeFileSync(reading, `#!/bin/sh\nprintf '%s\\n' '${line({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] } })}' '${line({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } })}' '${line({ type: "agent_settled", aborted: false })}'\n`);
    chmodSync(reading, 0o755);
    const afterRead = await draftFor(f, card.id, reading);
    assert.doesNotMatch(afterRead.problem, /did not finish/);
    assert.equal(afterRead.title, "feat(web): add feature file");
  } finally { f.cleanup(); }
});

test("github-pr: with neither a PR template nor a semantic-PR check, the draft is the card text and no agent runs", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "Add feature");
    const draft = await draftFor(f, card.id, join(f.dir, "no-such-pi"));
    assert.deepEqual({ ...draft }, { title: "Add feature", body: "Card body text.", source: "card", problem: "", templatePath: null, semantic: null });
    const integration = new Integration(f.board, f.data);
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github, { title: "Any title at all", body: draft.body });
    const [pr] = f.prs();
    assert.equal(pr.title, "Any title at all");
    assert.match(pr.body, /^Card body text\.\n\n---\n\nOpened by Topiary for card /);
  } finally { f.cleanup(); }
});

test("github-pr: when the batched PR list times out, each Review card is still linked and settled on its own", async () => {
  const f = fixture();
  try {
    // One card opened its PR through Approve; the other's PR was opened outside Topiary, so the card has no PR number yet.
    const open = await reviewedCard(f, "Open one");
    await approve(f, open.id);
    const merged = await reviewedCard(f, "Merged one");
    assert.equal(merged.prNumber, null);
    // Someone pushed the card's work by hand, and the PR was squash-merged.
    const mergedTree = join(f.data, "worktrees", merged.id);
    git(mergedTree, "add", "-A"); git(mergedTree, ...commitArgs, "by hand"); git(mergedTree, "push", "-q", "origin", `HEAD:refs/heads/topiary/${merged.id}`);
    const merge = f.squashMerge(`topiary/${merged.id}`);
    const [pr] = f.prs();
    f.setPrs([
      { ...pr, statusCheckRollup: [{ conclusion: "FAILURE" }] },
      { number: 200, url: "https://github.com/acme/widgets/pull/200", state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefName: `topiary/${merged.id}`, headRefOid: merge, statusCheckRollup: [] },
    ]);
    writeFileSync(join(f.ghDir, "list-fail"), "");
    const before = f.calls().length;
    await f.sync.syncBoard(f.repoBoard.id);

    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "", "a failed batched list is not a board error");
    const calls = f.calls().slice(before);
    assert.ok(calls.some(call => call[1] === "list" && !call.includes("--head")), "the batched list was tried");
    assert.ok(calls.some(call => call.includes(`topiary/${merged.id}`)), "the card was looked up by its branch");
    const current = f.board.getCard(open.id)!;
    assert.equal(current.status, "review");
    assert.equal(current.prNumber, 100);
    assert.equal(current.prChecks, "failing");
    assert.equal(current.prError ?? "", "");
    const done = f.board.getCard(merged.id)!;
    assert.equal(done.prNumber, 200, "the PR opened outside Topiary is linked");
    assert.equal(done.status, "done");
    assert.equal(git(f.repo, "rev-parse", "main"), merge, "main still fast-forwards");
  } finally { f.cleanup(); }
});

test("github-pr: a Failed card whose PR merges on GitHub is Done, and its open PR starts no runs", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "Failed with a PR");
    await approve(f, card.id);
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.prepare("UPDATE cards SET status='failed' WHERE id=?").run(card.id); } finally { db.close(); }
    const [pr] = f.prs();
    const runs = f.board.listRuns(card.id).length;
    f.setPrs([{ ...pr, mergeable: "CONFLICTING", statusCheckRollup: [{ conclusion: "FAILURE" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "failed");
    assert.equal(f.board.listRuns(card.id).length, runs, "no conflict repair or CI fix run on a Failed card");
    const merge = f.landUpstream("fixed-by-hand.txt");
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, statusCheckRollup: [] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done");
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
  } finally { f.cleanup(); }
});

test("github-pr: a PR closed without merging sends the card to Needs you with the reason", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "failed");
    assert.equal(current.prState, "CLOSED");
    assert.match(current.prError ?? "", /#100 was closed without merging/);
    assert.equal(externalRow(f, card.id), undefined);
  } finally { f.cleanup(); }
});

test("github-pr: gh errors from creating the PR reach the card verbatim, and the agent never pushed", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "bad title");
    writeFileSync(join(f.ghDir, "create-error"), "pull request create failed: GraphQL: Title must match ^(feat|fix): (createPullRequest)\n");
    await assert.rejects(approve(f, card.id), { message: "pull request create failed: GraphQL: Title must match ^(feat|fix): (createPullRequest)" });
    assert.equal(f.board.getCard(card.id)?.status, "review");
    // The prompt still forbids the agent from pushing; only the operator's Approve pushes.
    assert.match(f.board.listRuns(card.id)[0].output + readFileSync(new URL("../server/worker.ts", import.meta.url), "utf8"), /Do not stage, commit, push, create a PR/);
  } finally { f.cleanup(); }
});

test("github-pr: a refused push's hook output goes to the card's next run, which still waits for Approve", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  try {
    const card = await reviewedCard(f);
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Unused files (1)'\nexit 1\n");
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const error = await approve(f, card.id).catch((e: unknown) => e);
    assert.ok(error instanceof PushHookError);
    f.board.recordPushFailure(card.id, error.sha, error.output);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "push");
    f.board.dropCiFeedback(card.id);
    assert.ok(f.board.getCiFeedback(card.id), "a CI sync does not drop hook output");
    const worker = new Worker(f.board, f.data, fixPi);
    worker.start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /pre-push hook refused it/);
    assert.match(prompt, /Unused files \(1\)/);
    assert.match(prompt, /pushes this work through the repository's pre-push hook .* run the checks it runs before you finish/, "every github-pr run is told to run the hook's checks first");
    assert.doesNotMatch(prompt, /failed CI/);
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 0, "its result is not pushed without Approve");
    assert.equal(f.board.getCiFeedback(card.id), undefined);
  } finally { f.cleanup(); }
});

test("github-pr: a failing pre-push hook's stdout and stderr both reach the error, and push progress records each step and line", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    // Like silk-remix's knip hook: the noise goes to stderr, the actual findings to stdout.
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Missing API environment target' >&2\necho 'Unused exports (1)'\necho 'SETTINGS_TAB_IDS  settingsTabs.ts:9:14'\necho 'Failing command: npm run knip:ci' >&2\nexit 1\n");
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const integration = new Integration(f.board, f.data);
    const pending = integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.equal(integration.pushProgress(card.id)?.finishedAt, null, "progress exists while the push runs");
    // Git passes a pre-push hook's stdout to its own stdout, so the hook's two streams reach Topiary on separate pipes
    // and their lines interleave in whatever order they are read. Each stream's own lines stay in order.
    await assert.rejects(pending, (error: Error) => error instanceof PushHookError && error.message.startsWith("push failed: the repository's pre-push hook refused it.\n\n") && /Unused exports \(1\)\n(?:.*\n)*SETTINGS_TAB_IDS/.test(error.message) && /Missing API environment target/.test(error.message) && /npm run knip:ci/.test(error.message));
    const progress = integration.pushProgress(card.id)!;
    assert.match(progress.step, /^Pushing topiary\//, "the failed step is the push");
    assert.ok(progress.log.includes("SETTINGS_TAB_IDS  settingsTabs.ts:9:14"));
    assert.match(progress.error ?? "", /Unused exports/);
    assert.ok(progress.finishedAt);
    assert.equal(f.prs().length, 0, "no PR without a pushed branch");

    rmSync(join(f.repo, ".git", "hooks", "pre-push"));
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.equal(integration.pushProgress(card.id)?.step, "Done");
    assert.equal(integration.pushProgress(card.id)?.error, null);
  } finally { f.cleanup(); }
});

test("github-pr: a pre-push hook that prints the Discord webhook and fails leaves it out of push progress and the error", async () => {
  const f = fixture(), token = "push_hook_secret_token_for_the_test", hook = `https://discord.com/api/webhooks/3/${token}`;
  try {
    addWebhookSecret(hook);
    const card = await reviewedCard(f);
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), `#!/bin/sh\necho 'Posting to ${hook}' >&2\necho 'token ${token} is set'\nexit 1\n`);
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const integration = new Integration(f.board, f.data);
    const error = await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github).catch((e: unknown) => e);
    assert.ok(error instanceof PushHookError);
    const progress = integration.pushProgress(card.id)!;
    assert.ok(progress.log.includes("Posting to [redacted]") && progress.log.includes("token [redacted] is set"), progress.log.join("\n"));
    for (const text of [progress.log.join("\n"), progress.error ?? "", error.message, error.output]) assert.ok(!text.includes(token), text);
    assert.match(progress.error ?? "", /Posting to \[redacted\]/);
  } finally { f.cleanup(); }
});

test("github-pr: without gh, or when gh is signed out, the board shows an error and does nothing", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    const before = git(f.repo, "rev-parse", "main");
    f.landUpstream("later.txt");

    writeFileSync(join(f.ghDir, "auth-fail"), "");
    // The access check passed earlier and is reused, so the first gh call reports the sign-out...
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /GitHub CLI is not signed in.*not logged into/s);
    // ...and drops the reused check, so the next sync runs gh auth status again.
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /gh auth status failed.*not logged into/s);
    rmSync(join(f.ghDir, "auth-fail"));

    const missing = new GitHubSync(f.board, f.data, new GitHub(join(f.dir, "no-such-dir", "gh")));
    await missing.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /GitHub CLI unavailable: .*not installed/);
    assert.equal(f.board.getCard(card.id)?.status, "review", "no local fallback: the closed PR was not acted on");
    assert.equal(git(f.repo, "rev-parse", "main"), before, "main was not touched");
    await assert.rejects(new Integration(f.board, f.data).openPullRequest(f.board.getCard(card.id)!, "x".repeat(64), new GitHub(join(f.dir, "no-such-dir", "gh"))), /GitHub CLI unavailable/);

    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "", "a good sync clears the error");
    assert.equal(f.board.getCard(card.id)?.status, "failed");
  } finally { f.cleanup(); }
});

test("main fast-forward: clean main fast-forwards; dirty, diverged, or not-checked-out main is left alone and pauses pickup", async () => {
  const f = fixture();
  try {
    const tip = f.landUpstream("a.txt");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(git(f.repo, "rev-parse", "main"), tip, "clean fast-forward");
    assert.equal(await fastForwardMain(f.repo), false, "already current");

    // Dirty: tracked change on main.
    f.landUpstream("b.txt");
    writeFileSync(join(f.repo, "README.md"), "local edit\n");
    await f.sync.syncBoard(f.repoBoard.id);
    let error = f.board.getBoard(f.repoBoard.id)!.integrationError;
    assert.match(error, /uncommitted changes \(README\.md\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip);
    assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "local edit\n", "nothing stashed or reset");

    // Pickup pauses while the board has an integration error.
    const repoBoard = f.board.setAutoPickup(f.repoBoard.id, true, 1, 5);
    const waiting = f.board.createCard({ title: "Waiting", body: "", repo: f.repo });
    f.board.setStatus(waiting.id, "ready");
    assert.ok(f.board.getBoard(repoBoard.id)!.integrationError);
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), []);
    assert.throws(() => f.board.claim(waiting.id, "auto"), /not eligible/);
    git(f.repo, "checkout", "--", "README.md");

    // Diverged: a local commit on main.
    writeFileSync(join(f.repo, "local.txt"), "local\n"); git(f.repo, "add", "local.txt"); git(f.repo, ...commitArgs, "local commit");
    const local = git(f.repo, "rev-parse", "main");
    await f.sync.syncBoard(f.repoBoard.id);
    error = f.board.getBoard(f.repoBoard.id)!.integrationError;
    assert.match(error, /Local main has diverged from origin\/main \(1 local commit, 1 behind\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), local, "no reset or rebase");
    git(f.repo, "reset", "-q", "--hard", tip);

    // Not checked out: the root is on another branch.
    git(f.repo, "checkout", "-q", "-b", "scratch");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /on branch scratch, not main/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip);
    git(f.repo, "checkout", "-q", "main");

    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "");
    assert.equal(git(f.repo, "rev-parse", "main"), git(f.repo, "rev-parse", "origin/main"));
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [waiting.id], "pickup resumes once main is back in step");
  } finally { f.cleanup(); }
});

test("github-pr: a retry of an unpushed card whose base is behind is rebased onto origin/main before Pi starts", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    // Commit the attempt so the worktree is clean, as after the operator commits it; then origin moves on.
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt one");
    const tip = f.landUpstream("moved.txt");
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    assert.equal(f.board.getRun(run.id)?.status, "review");
    assert.match(f.board.getRun(run.id)!.output, /Rebasing the card branch onto origin\/main/);
    assert.equal(git(worktree, "rev-parse", "HEAD~1"), tip);

    // A conflicting origin/main fails the retry for the operator and leaves the branch unchanged.
    // The fake Pi rewrote the same feature.txt, so the worktree is clean again.
    const before = git(worktree, "rev-parse", "HEAD");
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "conflicting\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "conflict"); git(f.upstream, "push", "-q", "origin", "main");
    f.board.setStatus(card.id, "ready");
    const conflicted = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    assert.equal(conflicted.status, "failed");
    assert.match(conflicted.error ?? "", /Rebase onto origin\/main conflicted in feature\.txt; the card branch is unchanged/);
    assert.equal(git(worktree, "rev-parse", "HEAD"), before);
    assert.equal(f.board.getCard(card.id)?.status, "failed");

    // The conflict is recorded, so the next start is a repair run against origin/main and does not rebase again.
    assert.deepEqual(f.board.getMergeFailure(card.id)?.files, ["feature.txt"]);
    const argsFile = join(f.dir, "args"), argsPi = join(f.dir, "pi-args");
    writeFileSync(argsPi, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(argsPi, 0o755);
    // A refused push is still waiting: the hook-fix run failed on the conflict before Pi saw it, so the repair gets it.
    f.board.recordPushFailure(card.id, before, "Unused files (1)\nscripts/unused.ts");
    const repair = new Worker(f.board, f.data, argsPi).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(repair.id)?.status !== "running");
    assert.equal(f.board.getRun(repair.id)?.status, "review", f.board.getRun(repair.id)?.error ?? "");
    const prompt = readFileSync(argsFile, "utf8");
    assert.match(prompt, /merge-conflict repair attempt/);
    assert.match(prompt, /pre-push hook refused it/);
    assert.match(prompt, /scripts\/unused\.ts/);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the hook output is handed over once");
    assert.equal(f.board.getRun(repair.id)?.ciFix, 0, "the repair still waits for Approve");
    assert.match(prompt, /could not merge this card into origin\/main/);
    assert.ok(prompt.includes(git(f.repo, "rev-parse", "origin/main")), "prompt names the fetched origin/main tip");
    assert.equal(f.board.getMergeFailure(card.id), undefined, "cleared once the repair run reaches review");
  } finally { f.cleanup(); }
});

test("github-pr: a retry after a merge-based conflict repair merges the newer origin/main instead of replaying the conflict", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt one");
    // origin/main changes the same file, and the retry's rebase conflicts.
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "conflicting\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "conflict"); git(f.upstream, "push", "-q", "origin", "main");
    f.board.setStatus(card.id, "ready");
    const conflicted = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    assert.equal(conflicted.status, "failed");

    // The repair resolves it the way the repair prompt allows: merge origin/main into the card branch and commit.
    assert.throws(() => git(worktree, "merge", "--no-edit", "origin/main"));
    writeFileSync(join(worktree, "feature.txt"), "resolved\n"); git(worktree, "add", "feature.txt"); git(worktree, ...commitArgs, "--no-edit");
    f.board.clearMergeFailure(card.id);
    const repaired = git(worktree, "rev-parse", "HEAD");

    // origin/main moves on before the next start. Rebasing would drop the merge and replay attempt one onto the
    // conflicting commit again, so the retry merges the new tip instead and keeps the resolution.
    const tip = f.landUpstream("later.txt");
    f.board.setStatus(card.id, "ready");
    const retry = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(retry.id)?.status !== "running");
    assert.equal(f.board.getRun(retry.id)?.status, "review", f.board.getRun(retry.id)?.error ?? "");
    assert.match(f.board.getRun(retry.id)!.output, /Merging origin\/main into the card branch/);
    assert.equal(git(worktree, "rev-parse", "HEAD^1"), repaired, "the repair merge is kept");
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), tip, "the new origin/main tip is merged");
    assert.equal(f.board.getMergeFailure(card.id), undefined);
  } finally { f.cleanup(); }
});

// Worktrunk itself, when installed: `wt remove` cleans up a squash-merged card and `wt step rebase` rebases a retry.
test("github-pr with Worktrunk: wt removes a squash-merged Done card and rebases an unpushed retry", { skip: !worktrunkVersion("wt") && "wt is not installed" }, async () => {
  const f = fixture("wt");
  try {
    const retried = await reviewedCard(f, "Retry");
    const retryTree = join(f.data, "worktrees", retried.id);
    git(retryTree, "add", "-A"); git(retryTree, ...commitArgs, "attempt one");
    const tip = f.landUpstream("moved.txt");
    f.board.setStatus(retried.id, "ready");
    const run = new Worker(f.board, f.data, f.fakePi, "wt").start(f.board.getCard(retried.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    assert.equal(git(retryTree, "rev-parse", "HEAD~1"), tip, "wt step rebase put the attempt on origin/main");

    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    await approve(f, card.id);
    const [pr] = f.prs().filter(item => item.headRefName === `topiary/${card.id}`);
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge } }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.status, "done", f.board.getBoard(f.repoBoard.id)?.integrationError);
    assert.equal(existsSync(worktree), false, "wt removed the worktree");
    assert.equal(git(f.repo, "branch", "--list", `topiary/${card.id}`), "", "wt force-deleted the squash-merged branch");
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
  } finally { f.cleanup(); }
});

test("checks: only the newest run of each check counts, and cancelled checks are not sent to the agent", () => {
  const rollup = (statusCheckRollup: PullRequest["statusCheckRollup"]) => ({ statusCheckRollup });
  const run = (name: string, conclusion: string, startedAt: string) => ({ __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, startedAt });
  assert.equal(checksState(rollup([run("pr-body", "CANCELLED", "2026-01-01T00:00:00Z"), run("pr-body", "SUCCESS", "2026-01-01T00:01:00Z")])), "passing");
  assert.equal(checksState(rollup([run("lint", "SUCCESS", "2026-01-01T00:00:00Z"), run("lint", "FAILURE", "2026-01-01T00:01:00Z")])), "failing");
  assert.equal(checksState(rollup([{ status: "IN_PROGRESS", conclusion: "" }, { status: "COMPLETED", conclusion: "SUCCESS" }])), "pending", "unnamed checks are kept apart");
  const mixed = rollup([run("lint", "FAILURE", "2026-01-01T00:00:00Z"), run("deploy", "CANCELLED", "2026-01-01T00:00:00Z"), run("ok", "SUCCESS", "2026-01-01T00:00:00Z")]);
  assert.deepEqual(fixableFailures(mixed).map(check => check.name), ["lint"]);
  const log = "CI\tCheck\t\uFEFF2026-10-27T14:18:49.5588276Z ##[group]Run node check.ts\nCI\tCheck\t2026-10-27T14:18:51.5173558Z \u001b[36;1mDB test coverage: add a test\u001b[0m\nCI\tCheck\t2026-10-27T14:18:51.5231714Z ##[error]Process completed with exit code 1.\n";
  assert.equal(trimFailedLog(log), "DB test coverage: add a test\n##[error]Process completed with exit code 1.");
});

test("github-pr: a draft PR failing CI is not sent back until it is marked ready", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    // Mergify fails its merge protection because CI skipped every job on the draft.
    const rollup = [
      { __typename: "CheckRun", name: "Mergify Merge Protections", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done },
      { __typename: "CheckRun", name: "ci-heavy", workflowName: "CI", status: "COMPLETED", conclusion: "SKIPPED", startedAt: done, completedAt: done },
    ];
    const comments = f.comments().length;
    f.setPrs([{ ...pr, isDraft: true, headRefOid: pushed, statusCheckRollup: rollup }]);
    await sync.syncBoard(f.repoBoard.id);
    let current = f.board.getCard(card.id)!;
    assert.deepEqual(started, []);
    assert.equal(current.ciReworks, 0);
    assert.equal(current.reviewWait, null);
    assert.match(current.prError ?? "", /draft PR.*mark the PR ready/);
    assert.equal(f.comments().length, comments, "nothing is posted on the draft");

    f.setPrs([{ ...pr, isDraft: false, headRefOid: pushed, statusCheckRollup: rollup }]);
    await sync.syncBoard(f.repoBoard.id);
    current = f.board.getCard(card.id)!;
    assert.deepEqual(started, [card.id], "once ready, the failure goes back to the agent as usual");
  } finally { f.cleanup(); }
});

test("github-pr: a PR failing CI goes back to the agent with the failures, once per pushed commit", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  // This Pi records its prompt, then changes the work so the retry has something new to review.
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const started: string[] = [];
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); return worker.start(card); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/55" };
    writeFileSync(join(f.ghDir, "job-55.log"), "CI\tlint\t2026-10-27T14:18:51.5173558Z feature.txt: missing newline\n");

    // Another check still running: wait so the agent gets every failure at once.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { name: "test", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.board.getCard(card.id)!.prChecks, "failing");
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix", "Topiary is about to send the failure to Pi");

    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { ...lint, name: "test", conclusion: "SUCCESS", detailsUrl: "" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const latest = f.board.listRuns(card.id)[0]; assert.equal(latest.status, "review", `${latest.error} ${latest.output}`);
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, new RegExp(`failed CI at ${pushed}`));
    assert.match(prompt, /authorized to change that pull request \(#100, https:\/\/github.com\/acme\/widgets\/pull\/100\) with `gh pr edit`/);
    assert.match(prompt, /gh run rerun <run-id> --failed/);
    assert.match(prompt, /Do anything you can do in this worktree yourself/);
    assert.deepEqual(f.comments().map(c => c.number), [100]);
    assert.match(f.comments()[0].body, new RegExp(`^CI failed at ${pushed.slice(0, 12)}: \`CI / lint\`\\. Topiary sent this back .*automatic fix run 1 of 3`));
    assert.match(prompt, /### CI \/ lint: failure\nhttps:\/\/github.com\/acme\/widgets\/actions\/runs\/1\/job\/55\n\n```\nfeature.txt: missing newline\n```/);
    assert.doesNotMatch(prompt, /CI \/ test/, "passing checks are left out");
    let current = f.board.getCard(card.id)!;
    assert.equal(current.ciReworks, 1);
    assert.equal(current.reviewWait, null, "the fix run's work needs your Approve to reach the PR");
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the failures went to that run");

    // The same commit is not sent back twice, even though the PR still shows it failing.
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.prError, null);

    // Approving the fix pushes to the same PR, and a new failure sends it back again.
    const updated = await approve(f, card.id);
    assert.equal(updated.prNumber, 100);
    assert.equal(f.prs().length, 1, "the open PR was reused");
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.match(f.comments().at(-1)!.body, new RegExp(`^Topiary pushed ${fixed.slice(0, 12)}: changes the operator reviewed and approved`));
    assert.notEqual(fixed, pushed);
    f.setPrs([{ ...pr, headRefOid: fixed, statusCheckRollup: [lint] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    current = f.board.getCard(card.id)!;
    assert.equal(current.ciReworks, 2);
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run starts from origin/main merged in, and hears about checks that were cancelled", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt"), treeFile = join(f.dir, "tree.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nls > "${treeFile}"\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    // main moves after the PR head was pushed, and merges with the card cleanly.
    const tip = f.landUpstream("from-main.txt");
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/55" };
    const cancelled = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "CANCELLED", startedAt: done, completedAt: done };
    writeFileSync(join(f.ghDir, "job-55.log"), "CI\tlint\t2026-10-27T14:18:51.5173558Z feature.txt: missing newline\n");
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, cancelled] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const run = f.board.listRuns(card.id)[0];
    f.board.recordChangedFiles(run.id, 1);
    assert.equal(run.status, "review", `${run.error} ${run.output}`);
    assert.match(run.output, /Merging origin\/main into the card branch so the fix run sees what CI tested/);
    const worktree = join(f.data, "worktrees", card.id);
    assert.match(readFileSync(treeFile, "utf8"), /from-main\.txt/, "Pi started on a tree that includes main");
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), tip, "main is merged, not rebased in");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, new RegExp(`Topiary already merged origin/main \\(${tip}\\)`));
    assert.match(prompt, /### Not run\nThese checks were cancelled before they finished.*: CI \/ test\./);
  } finally { f.cleanup(); }
});

test("github-pr: CI fix runs retry a start that failed, stop at the limit, and leave work the operator is changing alone", async () => {
  const f = fixture();
  const started: string[] = [];
  let refuse = false;
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => {
    if (refuse) throw new Error("Repository is at its 1-run concurrency limit");
    started.push(card.id);
  });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);

    // Uncommitted work in the card worktree: someone is already on it.
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "scratch.txt"), "wip\n");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "a failure Topiary will not send back is yours");
    rmSync(join(worktree, "scratch.txt"));

    refuse = true;
    await sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /could not start a fix run yet: Repository is at its 1-run concurrency limit/);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "ci_fix", "the fix run starts on the next sync");
    refuse = false;
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id], "the next sync started it");
    assert.equal(f.board.getCard(card.id)!.ciReworks, 1, "a retried start is the same round");
    // The fake rework does not run Pi, so the failures are still waiting. A rerun that passes drops them.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint, { ...lint, startedAt: new Date().toISOString(), conclusion: "SUCCESS" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "stale failures are dropped once CI passes");
    assert.equal(f.board.getCard(card.id)!.prChecks, "passing");
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.ciReworks, 0, "a round that never ran is not counted");

    // The same commit failing again after that rerun is sent back again.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ ...lint, startedAt: new Date(Date.now() + 500).toISOString() }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    f.board.dropCiFeedback(card.id);

    // A new pushed commit that fails again, with the limit used up: the card stays in Review with the reason.
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ ...lint, startedAt: new Date(Date.now() + 1000).toISOString() }] }]);
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.prepare("UPDATE cards SET ciReworks=?, ciReworkSha='0000' WHERE id=?").run(maxCiReworks, card.id); } finally { db.close(); }
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id, card.id]);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /after 3 automatic fix runs/);
    const gaveUp = f.comments().filter(c => /Topiary has stopped sending it back/.test(c.body));
    assert.equal(gaveUp.length, 1);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /Topiary has stopped sending it back/.test(c.body)).length, 1, "said once");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /after 3 automatic fix runs/, "the reason stays on the card");
    assert.equal(f.board.getCard(card.id)!.reviewWait, null, "past the limit, CI is yours to fix");
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix the operator stops after an output block during a sync is not restarted, and its failures wait for a manual run", async () => {
  const f = fixture();
  const prompts = join(f.dir, "prompts"), once = join(f.dir, "once");
  const blocked = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs." } });
  // The first fix call is blocked by the provider and waits for Stop; any later call records its prompt and settles.
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nif [ -f '${once}' ]; then printf '%s\\n---\\n' "$last" >> '${prompts}'; printf '%s\\n' '{"type":"agent_settled","aborted":false}'; exit 0; fi\ntouch '${once}'\nprintf '%s\\n' '${blocked.replace(/'/g, "'\\''")}'\nexec sleep 30\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const started: string[] = [];
  let midSync = async () => {};
  // The sync lists its Review cards first, then asks GitHub for their PRs; the Stop lands in between.
  const github = Object.assign(Object.create(f.github) as GitHub, { listPullRequests: async (repo: string) => { await midSync(); return f.github.listPullRequests(repo); } });
  const sync = new GitHubSync(f.board, f.data, github, undefined, 60_000, card => { started.push(card.id); return worker.start(card, "manual", "to fix failing CI on the pull request"); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" }] }]);
    midSync = async () => {
      midSync = async () => {};
      f.board.recordCiFailure(card.id, pushed, "FAILED lint: SENTINEL_CI_FAILURE");
      const fix = worker.start(f.board.getCard(card.id)!, "manual", "to fix failing CI on the pull request");
      await waitFor(() => f.board.getRun(fix.id)!.output.includes("Provider request failed"));
      worker.stop(fix.id);
      await waitFor(() => f.board.getRun(fix.id)!.status !== "running");
    };
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "the sync's Review snapshot does not restart the stopped fix");
    assert.equal(f.board.listRuns(card.id).length, 2);
    assert.equal(f.board.getCard(card.id)!.status, "failed");
    assert.equal(f.board.getCard(card.id)!.failureSummary, "Stopped by hand");
    assert.match(f.board.getCiFeedback(card.id)?.failures ?? "", /SENTINEL_CI_FAILURE/);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "a Failed card's PR starts no runs");
    const manual = worker.start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(manual.id)!.status !== "running");
    assert.match(readFileSync(prompts, "utf8"), /SENTINEL_CI_FAILURE/, "the operator's run gets the failures the stopped fix took");
  } finally { f.cleanup(); }
});

test("github-pr: conflicts from CI-fix merges and PR conflict repairs count toward one hotspot under the file's real name", async () => {
  const f = fixture();
  // Every card writes its own line to a file whose name Git quotes in newline output ("notes \\303\\274.md").
  writeFileSync(f.fakePi, `#!/bin/sh\necho "card $(basename "$PWD")" > 'notes ü.md'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  const worker = new Worker(f.board, f.data, f.fakePi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card));
  try {
    const cards: Card[] = [];
    for (const title of ["CI fix", "Repair one", "Repair two"]) { const card = await reviewedCard(f, title); await approve(f, card.id); cards.push(card); }
    const [ciFix, ...repairs] = cards;
    const pushed = (id: string) => git(f.origin, "rev-parse", `refs/heads/topiary/${id}`);
    const prs = f.prs(), prFor = (id: string) => prs.find(pr => pr.headRefName === `topiary/${id}`)!;
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "notes ü.md"), "main\n"); git(f.upstream, "add", "notes ü.md"); git(f.upstream, ...commitArgs, "main edits notes"); git(f.upstream, "push", "-q", "origin", "main");
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done };
    // GitHub can report a PR mergeable while its checks fail; the fix run's own merge of main then conflicts.
    f.setPrs([
      { ...prFor(ciFix.id), headRefOid: pushed(ciFix.id), mergeable: "MERGEABLE", statusCheckRollup: [lint] },
      ...repairs.map(card => ({ ...prFor(card.id), headRefOid: pushed(card.id), mergeable: "CONFLICTING", statusCheckRollup: [] })),
    ]);
    assert.deepEqual(f.board.conflictHotspots(), {});
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => cards.every(card => { const [run] = f.board.listRuns(card.id); return run.attempt === 2 && run.status !== "running"; }));

    const ciRun = f.board.listRuns(ciFix.id)[0];
    assert.match(ciRun.output, /The merge conflicted in notes ü\.md; the card branch is unchanged/);
    assert.equal(f.board.getMergeFailure(ciFix.id), undefined, "the CI-fix merge leaves the card's merge-failure state alone");
    for (const card of repairs) assert.equal(f.board.listRuns(card.id)[0].ciFix, 2, "a conflict repair run");
    const hotspots = f.board.conflictHotspots()[f.repoBoard.repo];
    assert.deepEqual(hotspots?.map(item => [item.file, item.cards]), [["notes ü.md", 3]], "one file, counted once per card");
    assert.deepEqual([...hotspots[0].cardIds].sort(), cards.map(card => card.id).sort());
    // The local merge at Approve reads `ls-files -u -z`, so it records the same spelling and adds to the same row.
    f.board.recordMergeFailure(ciFix.id, ["notes ü.md"], "local merge conflict");
    assert.deepEqual(f.board.conflictHotspots()[f.repoBoard.repo].map(item => item.file), ["notes ü.md"]);
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run is pushed to the PR as it is, and a run the operator starts is pushed as a draft", async () => {
  const f = fixture();
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\necho fixed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const worker = new Worker(f.board, f.data, fixPi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card), serverPush(f, integration));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);

    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed while the run was going");

    await sync.syncBoard(f.repoBoard.id);
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.notEqual(fixed, pushed, "the fix was pushed without Approve");
    assert.match(f.comments().at(-1)!.body, /: a fix for the failing CI, pushed automatically without human review\./);
    assert.equal(f.prs().length, 1, "to the same PR");
    assert.equal(f.board.getCard(card.id)!.status, "review", "the card waits for the PR to merge");
    const pushes = () => git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: fixed, statusCheckRollup: [{ ...lint, conclusion: "SUCCESS" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(pushes(), fixed, "already pushed: nothing more to send");
    assert.equal(f.prs()[0].isDraft, false, "a CI fix leaves the PR ready");

    // A run the operator started is not a CI fix. Nobody approved it, so it turns the PR into a draft.
    f.board.setStatus(card.id, "ready");
    const run = worker.start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    assert.equal(f.board.getRun(run.id)?.ciFix, 0);
    await sync.syncBoard(f.repoBoard.id);
    assert.notEqual(pushes(), fixed, "pushed without Approve");
    assert.equal(f.prs()[0].isDraft, true, "as a draft");
    assert.match(f.comments().at(-2)!.body, /: the card's newest attempt, pushed automatically without approval, so the pull request is a draft/);
    assert.match(f.comments().at(-1)!.body, /^No one has reviewed this attempt yet/);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.prPushedRunId, run.id);
    assert.equal(after.prDraftRunId, run.id);
    assert.equal(after.reviewWait, null, "the person's turn");
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run that changes nothing says so on the PR and the card, once", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" };
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [lint] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 1);

    await sync.syncBoard(f.repoBoard.id);
    const said = () => f.comments().filter(c => /made no change, so nothing was pushed/.test(c.body));
    assert.equal(said().length, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /CI fix run made no change/);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(said().length, 1, "said once");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /CI fix run made no change/, "the reason stays on the card");
  } finally { f.cleanup(); }
});

/** A card whose PR is open and pushed, with main then changing `file` so the PR conflicts. */
async function conflictingPr(f: Fixture, file: string, mainText: string) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const [pr] = f.prs();
  const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(dirname(join(f.upstream, file)), { recursive: true });
  writeFileSync(join(f.upstream, file), mainText); git(f.upstream, "add", file); git(f.upstream, ...commitArgs, "main edits it"); git(f.upstream, "push", "-q", "origin", "main");
  f.setPrs([{ ...pr, headRefOid: pushed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
  return { card, pr, pushed };
}

test("github-pr: a small documentation conflict with main is repaired and pushed without Approve", async () => {
  const f = fixture();
  writeFileSync(f.fakePi, `#!/bin/sh\nmkdir -p docs && echo card > docs/notes.md\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  const repairPi = join(f.dir, "pi-merge");
  writeFileSync(repairPi, `#!/bin/sh\ngit merge origin/main >/dev/null 2>&1\nprintf 'card\\nmain\\n' > docs/notes.md\ngit add docs/notes.md\ngit -c user.name=t -c user.email=t@t commit -qm resolve\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(repairPi, 0o755);
  const worker = new Worker(f.board, f.data, repairPi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card),
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
  try {
    const { card, pr, pushed } = await conflictingPr(f, "docs/notes.md", "main\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review" && f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 2, "a conflict repair run");
    assert.equal(f.comments().filter(c => /conflicts with main at .* in `docs\/notes\.md`/.test(c.body)).length, 1);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed, "nothing pushed while the run was going");

    await sync.syncBoard(f.repoBoard.id);
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    assert.notEqual(fixed, pushed, "the resolution was pushed without Approve");
    assert.equal(git(f.origin, "show", `${fixed}:docs/notes.md`), "card\nmain");
    assert.equal(f.prs().length, 1, "to the same PR");
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "MERGEABLE", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /conflicts with main at/.test(c.body)).length, 1, "said once");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), fixed);
  } finally { f.cleanup(); }
});

test("github-pr: any conflict is attempted, and an agent that leaves it alone says so on the PR once", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card), async () => undefined);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status === "review");
    assert.equal(f.comments().filter(c => /conflicts with main at .* in `feature\.txt`/.test(c.body)).length, 1, "attempted although it is not a documentation file");
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    const said = f.comments().filter(c => /made no change, so nothing was pushed/.test(c.body));
    assert.equal(said.length, 1);
    assert.match(said[0].body, /resolve the conflict/);
    assert.equal(f.board.listRuns(card.id).length, 2, "not retried for the same conflict");
  } finally { f.cleanup(); }
});

test("github-pr: after three automatic conflict repairs a person is told, once", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); }, async () => undefined);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.prepare("UPDATE cards SET conflictRepairs=3 WHERE id=?").run(card.id); } finally { db.close(); }
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "no repair run");
    assert.equal(f.comments().filter(c => /3 automatic repairs have already been tried/.test(c.body)).length, 1);
    // Main moving on does not reopen a conflict a person already has.
    writeFileSync(join(f.upstream, "other.txt"), "x\n"); git(f.upstream, "add", "other.txt"); git(f.upstream, ...commitArgs, "main moves"); git(f.upstream, "push", "-q", "origin", "main");
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "still no repair run");
    assert.equal(f.comments().filter(c => /conflicts with main at/.test(c.body)).length, 1, "said once across main tips");
    assert.match(f.board.getCard(card.id)!.prError ?? "", /a person needs to resolve it/);
  } finally { f.cleanup(); }
});

/** A fake Pi that adds a line to feature.txt, so each attempt changes the work. */
function appendingPi(f: Fixture, line: string) {
  const pi = join(f.dir, `pi-${line}`);
  writeFileSync(pi, `#!/bin/sh\necho ${line} >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(pi, 0o755);
  return pi;
}

test("github-pr: a reviewer hand-off on a card with an open PR is pushed as a draft with its findings, and a conflict then starts a repair with no Approve", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); }, serverPush(f, integration));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const branch = `topiary/${card.id}`, first = git(f.origin, "rev-parse", `refs/heads/${branch}`);
    f.board.setAutoReview(f.repoBoard.id, true);
    // A send-back's new attempt reaches Review; the agent reviewer is still on it, so nothing is pushed.
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, appendingPi(f, "rework")).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    f.board.beginAutoReview(card.id, run.id);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "agent_review");
    f.setPrs([{ ...pr, headRefOid: first, statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), first, "not pushed during the agent review");

    // It ends needs_human, as the reviewer's last send-back does: the attempt goes to the PR, which becomes a draft.
    f.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: copy", "", undefined, "The agent reviewer left this for a person:\n\nCheck the copy on the empty state.");
    await sync.syncBoard(f.repoBoard.id);
    const second = git(f.origin, "rev-parse", `refs/heads/${branch}`);
    assert.notEqual(second, first, "pushed with no Approve");
    assert.equal(git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD"), second, "the worktree matches the PR");
    assert.equal(f.prs().length, 1, "to the same PR");
    assert.equal(f.prs()[0].isDraft, true, "as a draft");
    assert.match(f.comments().at(-1)!.body, /^The agent reviewer left this for a person:\n\nCheck the copy on the empty state\./);
    const drafted = f.board.getCard(card.id)!;
    assert.deepEqual([drafted.prPushedRunId, drafted.prDraftRunId, drafted.reviewWait], [run.id, run.id, null]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /Check the copy/.test(c.body)).length, 1, "pushed and said once");

    // Main then conflicts with the PR: the repair starts at once, since the worktree holds the PR head.
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "feature.txt"), "main version\n"); git(f.upstream, "add", "feature.txt"); git(f.upstream, ...commitArgs, "main edits it"); git(f.upstream, "push", "-q", "origin", "main");
    f.setPrs([{ ...f.prs()[0], headRefOid: second, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id], "a conflict repair started");
    assert.equal(f.board.getCiFeedback(card.id)?.source, "conflict");
    assert.equal(f.comments().filter(c => /conflicts with main at .* Topiary sent it back to its coding agent to merge main in/.test(c.body)).length, 1);
  } finally { f.cleanup(); }
});

test("github-pr: an approved push ends the draft Topiary made, and marking the PR ready on GitHub does too", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, integration));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const attempt = async (line: string) => {
      f.board.setStatus(card.id, "ready");
      const run = new Worker(f.board, f.data, appendingPi(f, line)).start(f.board.getCard(card.id)!);
      await waitFor(() => f.board.getRun(run.id)?.status !== "running");
      return run;
    };
    await attempt("second");
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.prs()[0].isDraft, true);
    // The agent reviewer approves the next attempt: its push makes the PR ready again.
    await attempt("third");
    const latest = f.board.getCard(card.id)!;
    await integration.openPullRequest(latest, integration.review(latest).fingerprint, f.github, undefined, "agent-review");
    assert.equal(f.prs()[0].isDraft, false);
    assert.equal(f.board.getCard(card.id)!.prDraftRunId, null);
    // Drafted again, then a person marks it ready on GitHub.
    await attempt("fourth");
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.prs()[0].isDraft, true);
    assert.ok(f.board.getCard(card.id)!.prDraftRunId);
    f.setPrs([{ ...f.prs()[0], isDraft: false }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.prDraftRunId, null);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github", "waits on GitHub, not on the person");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict on a PR someone else pushed to is not repaired, and the card and the PR say why, once", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); }, async () => undefined);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main version\n");
    const theirs = pushToBranch(f, `topiary/${card.id}`, "theirs.txt");
    f.setPrs([{ ...pr, headRefOid: theirs, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [], "no repair over work the worktree lacks");
    const said = f.comments().filter(c => /has commits from outside Topiary that the card's worktree doesn't have/.test(c.body));
    assert.equal(said.length, 1, "said on the PR once");
    assert.match(f.board.getCard(card.id)!.prError ?? "", new RegExp(`someone else pushed to topiary/${card.id}`));
    assert.equal(f.board.listCardEvents(card.id).filter(e => /someone else pushed/.test(e.reason ?? "")).length, 1, "in History once");
  } finally { f.cleanup(); }
});

test("github-pr: an unpushed attempt left from before is pushed on the first sync, and a push that fails is not retried", async () => {
  const f = fixture();
  const pushes: (string | undefined)[] = [];
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), statusCheckRollup: [] }]);
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, appendingPi(f, "older")).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, async (_card, _target, findings) => { pushes.push(findings); throw new Error("network down"); });
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(pushes.length, 1, "tried once");
    assert.match(pushes[0] ?? "", /^No one has reviewed this attempt yet/, "as an unapproved attempt");
    assert.equal(f.board.listCardEvents(card.id).filter(e => /could not push attempt 2 .* network down\. Approve pushes it/.test(e.reason ?? "")).length, 1);
  } finally { f.cleanup(); }
});

/** A card with an open, ready PR and a newer attempt at Review that is not on it yet. `before` runs before that attempt starts. */
async function newerAttempt(f: Fixture, line = "second", before?: () => Promise<void>) {
  const card = await reviewedCard(f);
  await approve(f, card.id);
  const branch = `topiary/${card.id}`, first = git(f.origin, "rev-parse", `refs/heads/${branch}`);
  const [pr] = f.prs();
  f.setPrs([{ ...pr, headRefOid: first, statusCheckRollup: [] }]);
  await before?.();
  f.board.setStatus(card.id, "ready");
  const run = new Worker(f.board, f.data, appendingPi(f, line)).start(f.board.getCard(card.id)!);
  await waitFor(() => f.board.getRun(run.id)?.status !== "running");
  return { card, run, branch, first, pr };
}

test("github-pr: a sync push updates only the PR it was scheduled for, and opens no other when that one closes", async () => {
  for (const when of ["before the push", "before the final PR lookup"]) {
    const f = fixture();
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, new Integration(f.board, f.data)));
    try {
      const { card, branch, first } = await newerAttempt(f);
      if (when === "before the push") writeFileSync(join(f.ghDir, "close-on-undo"), "");
      else {
        // The pre-push hook closes the PR, so it is closed by the time Topiary looks it up again after pushing.
        const hook = join(f.repo, ".git", "hooks", "pre-push");
        writeFileSync(hook, `#!/bin/sh\nnode -e 'const fs=require("fs"),p=process.argv[1],prs=JSON.parse(fs.readFileSync(p,"utf8"));prs.forEach(pr=>pr.state="CLOSED");fs.writeFileSync(p,JSON.stringify(prs))' "${join(f.ghDir, "prs.json")}"\n`);
        chmodSync(hook, 0o755);
      }
      await sync.syncBoard(f.repoBoard.id);
      assert.equal(f.prs().length, 1, `${when}: no replacement PR`);
      assert.equal(f.calls().filter(call => call[1] === "create").length, 1, `${when}: only the first PR was ever created`);
      if (when === "before the push") assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), first, "nothing pushed to a closed PR");
      assert.equal(f.board.listCardEvents(card.id).filter(e => /could not push/.test(e.reason ?? "")).length, 0, "a closed PR is not a push failure");
    } finally { f.cleanup(); }
  }
});

test("github-pr: a sync push stops when the card leaves Review on the way, and waits behind an Approve instead of repeating it", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  try {
    // Closed between the poll and the push: nothing changes on GitHub.
    const closing = await newerAttempt(f);
    const closeFirst = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, (card, target, findings) => {
      f.board.closeReview(card.id);
      return serverPush(f, integration)(card, target, findings);
    });
    await closeFirst.syncBoard(f.repoBoard.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${closing.branch}`), closing.first, "not pushed");
    assert.equal(f.prs()[0].isDraft, false, "not drafted");
    assert.equal(f.calls().filter(call => call.includes("--undo")).length, 0);
  } finally { f.cleanup(); }
  const g = fixture();
  const shared = new Integration(g.board, g.data);
  try {
    // An Approve already pushing: the sync push waits for it, then finds the attempt on the PR and leaves it ready.
    const { card, run, branch } = await newerAttempt(g);
    const approving = shared.openPullRequest(g.board.getCard(card.id)!, shared.review(g.board.getCard(card.id)!).fingerprint, g.github);
    await new GitHubSync(g.board, g.data, g.github, undefined, 60_000, () => undefined, serverPush(g, shared)).syncBoard(g.repoBoard.id);
    await approving;
    assert.equal(g.board.getCard(card.id)!.prPushedRunId, run.id);
    assert.equal(git(g.origin, "rev-parse", `refs/heads/${branch}`), git(join(g.data, "worktrees", card.id), "rev-parse", "HEAD"));
    assert.equal(g.prs()[0].isDraft, false, "the person approved it, so the PR stays ready");
    assert.equal(g.comments().filter(c => /pushed automatically without approval/.test(c.body)).length, 0);
  } finally { g.cleanup(); }
});

test("github-pr: an automatic push leaves someone else's commits on the branch alone, and says so on the card and the PR", async () => {
  // Diverged: someone pushed to the branch and the card has a newer attempt.
  const f = fixture();
  try {
    const { card, branch } = await newerAttempt(f);
    const worktree = join(f.data, "worktrees", card.id), before = git(worktree, "rev-parse", "HEAD");
    const theirs = pushToBranch(f, branch, "theirs.txt");
    f.setPrs([{ ...f.prs()[0], headRefOid: theirs }]);
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, new Integration(f.board, f.data)));
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "their commit stays");
    assert.ok(!git(worktree, "log", "--format=%H").split("\n").includes(theirs), "not merged into the worktree");
    assert.equal(git(worktree, "rev-parse", "HEAD"), before, "nothing committed");
    assert.equal(f.prs()[0].isDraft, false, "the PR is left as it was");
    assert.equal(f.comments().filter(c => /has commits from outside Topiary .* won't push here or repair this pull request/.test(c.body)).length, 1);
    assert.match(f.board.getCard(card.id)!.prError ?? "", new RegExp(`Someone else pushed to topiary/${card.id}`));
    assert.equal(f.board.listCardEvents(card.id).filter(e => /Someone else pushed/.test(e.reason ?? "")).length, 1);
  } finally { f.cleanup(); }
  // Remote only: the branch moved past the card's pushed work, which the card has nothing to add to.
  const g = fixture();
  const integration = new Integration(g.board, g.data);
  try {
    const { card, branch } = await newerAttempt(g);
    await new GitHubSync(g.board, g.data, g.github, undefined, 60_000, () => undefined, serverPush(g, integration)).syncBoard(g.repoBoard.id);
    assert.equal(g.prs()[0].isDraft, true, "the unapproved attempt made a draft");
    const worktree = join(g.data, "worktrees", card.id), ours = git(worktree, "rev-parse", "HEAD");
    const theirs = pushToBranch(g, branch, "theirs.txt");
    const fresh = () => g.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(fresh(), integration.review(fresh()).fingerprint, g.github, undefined, "agent-review"), /Someone else pushed/);
    assert.equal(git(worktree, "rev-parse", "HEAD"), ours, "the agent's push changed nothing");
    assert.equal(g.prs()[0].isDraft, true, "and did not mark unseen commits ready");
    // A person's Approve catches the worktree up, but the new head needs a fresh review before the PR is ready.
    await integration.openPullRequest(fresh(), integration.review(fresh()).fingerprint, g.github);
    assert.equal(git(worktree, "rev-parse", "HEAD"), theirs);
    assert.equal(g.prs()[0].isDraft, true, "still a draft after catching up");
    assert.ok(fresh().prDraftRunId);
    await integration.openPullRequest(fresh(), integration.review(fresh()).fingerprint, g.github);
    assert.equal(g.prs()[0].isDraft, false, "approving the reviewed head marks it ready");
    assert.equal(git(g.origin, "rev-parse", `refs/heads/${branch}`), theirs, "with nothing to push");
  } finally { g.cleanup(); }
});

test("github-pr: an attempt that changed nothing still turns the PR into a draft and posts its hand-off, once", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, new Integration(f.board, f.data)));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const branch = `topiary/${card.id}`, first = git(f.origin, "rev-parse", `refs/heads/${branch}`);
    f.setPrs([{ ...f.prs()[0], headRefOid: first, statusCheckRollup: [] }]);
    f.board.setAutoReview(f.repoBoard.id, true);
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, idlePi).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    assert.equal(git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD"), first, "the worktree is the PR head");
    f.board.beginAutoReview(card.id, run.id);
    f.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: tests", "", undefined, "The agent reviewer left this for a person:\n\nThe tests don't cover the empty list.");
    const before = f.comments().length;
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), first, "no Git push");
    assert.equal(f.prs()[0].isDraft, true, "drafted");
    const added = f.comments().slice(before).map(c => c.body);
    assert.equal(added.length, 1, "one comment: the findings, no push announcement");
    assert.match(added[0], /The tests don't cover the empty list/);
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, run.id);
  } finally { f.cleanup(); }
});

/** `f.github`, with `hook` run as GitHub answers each `view` (just before) or `markDraft` (just after). */
function githubWith(f: Fixture, method: "view" | "markDraft", hook: (count: number) => void): GitHub {
  const github = Object.create(f.github) as GitHub;
  let count = 0;
  const original = f.github[method].bind(f.github) as (...args: never[]) => Promise<unknown>;
  (github as unknown as Record<string, unknown>)[method] = async (...args: never[]) => {
    if (method === "view") hook(++count);
    const result = await original(...args);
    if (method === "markDraft") hook(++count);
    return result;
  };
  return github;
}

test("github-pr: an agent-approved update stops when its open PR closes before the final lookup, and opens no other", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  try {
    const { card, branch } = await newerAttempt(f);
    f.board.recordPullRequest(card.id, { number: 100, url: f.prs()[0].url, state: "OPEN" });
    // The pre-push hook closes the PR, so it is closed by the time Topiary looks it up again after pushing.
    const hook = join(f.repo, ".git", "hooks", "pre-push");
    writeFileSync(hook, `#!/bin/sh\nnode -e 'const fs=require("fs"),p=process.argv[1],prs=JSON.parse(fs.readFileSync(p,"utf8"));prs.forEach(pr=>pr.state="CLOSED");fs.writeFileSync(p,JSON.stringify(prs))' "${join(f.ghDir, "prs.json")}"\n`);
    chmodSync(hook, 0o755);
    const fresh = f.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(fresh, integration.review(fresh).fingerprint, f.github, undefined, "agent-review"), PullRequestGoneError);
    assert.equal(f.prs().length, 1, "no replacement PR");
    assert.equal(f.calls().filter(call => call[1] === "create").length, 1);
    assert.ok(git(f.origin, "rev-parse", `refs/heads/${branch}`));
  } finally { f.cleanup(); }
});

test("github-pr: findings that failed to post stay bound to their PR: retried there, and dropped once the card links another", async () => {
  for (const relink of [false, true]) {
    const f = fixture();
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, new Integration(f.board, f.data)));
    try {
      // Auto-review off, so the comment is the note that no one reviewed it: it has no review job to hang on.
      const { card } = await newerAttempt(f);
      writeFileSync(join(f.ghDir, "comment-error"), "");
      await sync.syncBoard(f.repoBoard.id);
      assert.equal(f.prs()[0].isDraft, true);
      rmSync(join(f.ghDir, "comment-error"));
      if (relink) f.setPrs([{ ...f.prs()[0], state: "CLOSED" }, { ...f.prs()[0], number: 999, url: "https://github.com/acme/widgets/pull/999" }]);
      if (relink) f.board.recordPullRequest(card.id, { number: 999, url: "https://github.com/acme/widgets/pull/999", state: "OPEN" });
      await sync.syncBoard(f.repoBoard.id);
      await sync.syncBoard(f.repoBoard.id);
      const notes = f.comments().filter(c => c.body.startsWith("No one has reviewed this attempt yet"));
      if (relink) assert.equal(notes.length, 0, "never posted on #999");
      else assert.deepEqual(notes.map(c => c.number), [100], "posted once, on #100");
    } finally { f.cleanup(); }
  }
});

test("github-pr: completed findings go on the PR even after auto-review is turned off", async () => {
  const f = fixture();
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, new Integration(f.board, f.data)));
  try {
    const { card, run } = await newerAttempt(f, "second", async () => {
      f.board.setAutoReview(f.repoBoard.id, true);
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    f.board.beginAutoReview(card.id, run.id);
    f.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: tests", "", undefined, "The agent reviewer left this for a person:\n\nThe empty list is not handled.");
    f.board.setAutoReview(f.repoBoard.id, false);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /The empty list is not handled/.test(c.body)).length, 1);
    assert.equal(f.comments().filter(c => c.body.startsWith("No one has reviewed this attempt yet")).length, 0);
  } finally { f.cleanup(); }
});

test("github-pr: an unattended push rechecks the card after every wait: a card closed during the final GitHub view is not pushed", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  try {
    const { card, branch, first } = await newerAttempt(f);
    const github = githubWith(f, "view", () => f.board.closeReview(card.id));
    const fresh = f.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(fresh, "", github, undefined, "attempt", undefined, "findings", { prNumber: 100, guard: () => {} }), PushHeld);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), first, "not pushed");
    assert.equal(f.comments().filter(c => c.body === "findings").length, 0, "no findings posted");
    assert.equal(f.board.getCard(card.id)!.prPushedRunId === f.board.listRuns(card.id)[0].id, false, "not recorded as pushed");
  } finally { f.cleanup(); }
});

test("github-pr: a CI fix run that changed nothing is not recorded or announced while a person reviews it", async () => {
  const f = fixture();
  const idlePi = join(f.dir, "pi-idle");
  writeFileSync(idlePi, `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(idlePi, 0o755);
  const worker = new Worker(f.board, f.data, idlePi);
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => worker.start(card), serverPush(f, integration));
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done, detailsUrl: "https://ci.example/lint" }] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const run = f.board.listRuns(card.id)[0];
    assert.equal(run.ciFix, 1);
    f.board.addReviewComment(card.id, run.id, integration.review(f.board.getCard(card.id)!).fingerprint, "", 0, "context", "", "Wait, check this");
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.comments().filter(c => /made no change/.test(c.body)).length, 0);
    assert.notEqual(f.board.getCard(card.id)!.prPushedRunId, run.id);
  } finally { f.cleanup(); }
});

test("github-pr: a sync push takes the attempt as the hook check left it, so a formatter's change does not use up its push", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  try {
    const { card, branch } = await newerAttempt(f);
    const worktree = join(f.data, "worktrees", card.id);
    const stale = integration.review(f.board.getCard(card.id)!).fingerprint;
    const formatter = async () => { writeFileSync(join(worktree, "feature.txt"), "formatted\n"); return null; };
    await integration.openPullRequest(f.board.getCard(card.id)!, stale, f.github, undefined, "attempt", formatter, "findings", { prNumber: 100, guard: () => {} });
    assert.equal(git(f.origin, "show", `refs/heads/${branch}:feature.txt`), "formatted");
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, f.board.listRuns(card.id)[0].id);
  } finally { f.cleanup(); }
});

test("github-pr: an unapproved attempt goes only to a draft: a PR marked ready after Topiary drafted it is drafted again, or not pushed to", async () => {
  for (const always of [false, true]) {
    const f = fixture();
    const integration = new Integration(f.board, f.data);
    try {
      const { card, branch, first } = await newerAttempt(f);
      // Someone marks the PR ready right after each draft (always) or only the first (not always).
      const github = githubWith(f, "markDraft", count => { if (always || count === 1) f.setPrs(f.prs().map(pr => ({ ...pr, isDraft: false }))); });
      const pushing = integration.openPullRequest(f.board.getCard(card.id)!, "", github, undefined, "attempt", undefined, "findings", { prNumber: 100, guard: () => {} });
      if (always) {
        await assert.rejects(pushing, PushHeld);
        assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), first, "nothing pushed to a ready PR");
      } else {
        await pushing;
        assert.notEqual(git(f.origin, "rev-parse", `refs/heads/${branch}`), first);
        assert.equal(f.prs()[0].isDraft, true, "drafted again before the push");
      }
    } finally { f.cleanup(); }
  }
});

test("github-pr: an automatic push refused for someone else's commits leaves the card's branch where it was", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  try {
    const { card, branch } = await newerAttempt(f);
    const worktree = join(f.data, "worktrees", card.id), head = git(worktree, "rev-parse", "HEAD"), status = git(worktree, "status", "--porcelain");
    assert.ok(status, "the attempt is not committed yet");
    pushToBranch(f, branch, "theirs.txt");
    const fresh = f.board.getCard(card.id)!;
    await assert.rejects(integration.openPullRequest(fresh, "", f.github, undefined, "attempt", undefined, "findings", { prNumber: 100, guard: () => {} }), /Someone else pushed/);
    assert.equal(git(worktree, "rev-parse", "HEAD"), head, "nothing committed");
    assert.equal(git(worktree, "status", "--porcelain"), status);
    assert.equal(f.prs()[0].isDraft, false);
  } finally { f.cleanup(); }
});

test("github-pr: Approve does not mark a draft ready when someone pushes to it during the final lookup", async () => {
  const f = fixture();
  const integration = new Integration(f.board, f.data);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined, serverPush(f, integration));
  try {
    const { card, branch } = await newerAttempt(f);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.prs()[0].isDraft, true, "the unapproved attempt made a draft");
    let theirs = "";
    const github = githubWith(f, "view", () => { if (!theirs) theirs = pushToBranch(f, branch, "theirs.txt"); });
    f.board.setStatus(card.id, "ready");
    const run = new Worker(f.board, f.data, appendingPi(f, "third")).start(f.board.getCard(card.id)!);
    await waitFor(() => f.board.getRun(run.id)?.status !== "running");
    const fresh = f.board.getCard(card.id)!;
    await integration.openPullRequest(fresh, integration.review(fresh).fingerprint, github);
    assert.ok(theirs);
    assert.equal(f.prs()[0].isDraft, true, "still a draft");
    assert.equal(f.board.getCard(card.id)!.prForeignHead, theirs);
    assert.match(f.board.listCardEvents(card.id).at(-1)?.reason ?? "", /before Topiary marked pull request #100 ready, so it stays a draft/);
  } finally { f.cleanup(); }
});

test("github-pr: someone else's push to a green PR makes the card the person's turn, so the Approve its notice names is offered", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const branch = `topiary/${card.id}`, [pr] = f.prs();
    const green = [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" }];
    f.setPrs([{ ...pr, headRefOid: git(f.origin, "rev-parse", `refs/heads/${branch}`), statusCheckRollup: green }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    const theirs = pushToBranch(f, branch, "theirs.txt");
    f.setPrs([{ ...pr, headRefOid: theirs, statusCheckRollup: green }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.prForeignHead, theirs);
    assert.equal(after.reviewWait, null, "Approve is offered");
    assert.match(after.prError ?? "", /Approve the card to bring those commits/);
  } finally { f.cleanup(); }
});

test("github-pr: a PR merged without the card's newest attempt leaves the card, its worktree and branch in place, and says what merged", async () => {
  const f = fixture();
  try {
    const { card, branch, first } = await newerAttempt(f);
    const worktree = join(f.data, "worktrees", card.id);
    git(worktree, "add", "-A"); git(worktree, ...commitArgs, "attempt two");
    const merge = f.squashMerge(branch);
    f.setPrs([{ ...f.prs()[0], state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: first }]);
    await f.sync.syncBoard(f.repoBoard.id);
    await f.sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.status, "review", "not Done");
    assert.equal(after.prNumber, null, "unlinked from the merged PR");
    assert.ok(existsSync(worktree), "worktree kept");
    assert.ok(git(f.repo, "branch", "--list", branch), "branch kept");
    assert.equal(f.board.listCardEvents(card.id).filter(e => /Pull request #100 merged without .* the card's newest commit \(attempt 2\)/.test(e.reason ?? "")).length, 1);
    assert.equal(externalRow(f, card.id), undefined);
  } finally { f.cleanup(); }
});

/**
 * Wired as the server wires them: an approving agent reviewer, whose push and GitHub sync's push share one capped
 * hook send-back, and AutoPickup to start a refused push's fix once a run can start.
 */
function approvingReviewer(f: Fixture) {
  const reviewerPi = join(f.dir, "pi-reviewer");
  const verdict = JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "test", model: "reviewer", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } } });
  writeFileSync(reviewerPi, `#!/bin/sh\ncat > /dev/null\ncat <<'EVENTS'\n${verdict}\n{"type":"agent_settled","aborted":false}\nEVENTS\n`);
  chmodSync(reviewerPi, 0o755);
  const integration = new Integration(f.board, f.data);
  const worker = new Worker(f.board, f.data, appendingPi(f, "fix"));
  const readiness = new Readiness(f.board, integration, {
    draft: async () => ({ title: "feat: add feature", body: "Body", source: "card", problem: "", templatePath: null, semantic: null }),
    sendBack: (card, error) => error instanceof PushHookError && worker.sendBackHookFailure(card, "push", error.sha, error.output),
  });
  const auto = new AutoReview(f.board, integration, reviewerPi, card => worker.start(card),
    (card, fingerprint) => readiness.pushOrSendBack(card, true, () => integration.openPullRequest(card, fingerprint, f.github, undefined, "agent-review")));
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => undefined,
    (card, target, findings) => readiness.pushOrSendBack(card, true, () => serverPush(f, integration)(card, target, findings)));
  return { worker, readiness, auto, sync, pickup: new AutoPickup(f.board, worker) };
}

test("github-pr: the agent reviewer's push refused by the pre-push hook queues a fix that starts once the review ends, with no sync", async () => {
  const f = fixture();
  const { auto, pickup, readiness } = approvingReviewer(f);
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    prePushHook(f, join(f.dir, "hook.log"), 1);
    const card = await reviewedCard(f);
    await auto.tick();
    assert.equal(f.board.getCiFeedback(card.id)?.source, "push", "the refusal waits for the review to let go of the card");
    assert.equal(readiness.status(card.id).hooks?.sentBack, true, "and counts toward the send-back cap");
    assert.equal(f.board.listRuns(card.id).length, 1);
    pickup.tick();
    assert.equal(f.board.listRuns(card.id).length, 2, "the fix started");
    assert.match(f.board.listCardEvents(card.id).at(-1)?.reason ?? "", /to fix the failing pre-push hook/);
    await waitFor(() => f.board.listRuns(card.id)[0]?.status !== "running");
  } finally { f.cleanup(); }
});

test("github-pr: with auto-review on and limits off, an always-refusing pre-push hook goes back to the agent twice, then waits for a person", async () => {
  const f = fixture();
  const { worker, readiness, auto, sync, pickup } = approvingReviewer(f);
  try {
    assert.equal(f.board.getBoard(f.repoBoard.id)!.limitsEnabled, false);
    const { card } = await newerAttempt(f, "second");
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    // Run attempt 2 again so it finishes after auto-review was turned on.
    f.board.setStatus(card.id, "ready");
    worker.start(f.board.getCard(card.id)!);
    const log = join(f.dir, "hook.log");
    prePushHook(f, log, 1);
    const round = async () => {
      await waitFor(() => f.board.listRuns(card.id)[0]?.status !== "running");
      await auto.tick();
      pickup.tick();
      await sync.syncBoard(f.repoBoard.id);
    };
    for (let i = 0; i < 8; i++) await round();
    assert.equal(f.board.listCardEvents(card.id).filter(e => /started to fix the failing pre-push hook/.test(e.reason ?? "")).length, 2, "two hook fixes");
    assert.equal(f.board.listRuns(card.id).length, 5, "the three attempts started by hand and the two hook fixes, no more");
    assert.equal(f.board.getCiFeedback(card.id), undefined, "nothing queued for a later run");
    assert.equal(f.board.getCard(card.id)!.status, "review");
    assert.equal(f.board.listCardEvents(card.id).filter(e => /already sent it back 2 times in a row, so a person decides now/.test(e.reason ?? "")).length, 1);
    assert.match(readiness.status(card.id).hooks?.detail ?? "", /Unused files \(1\)/, "the hook output is kept for Approve");
    const refused = hookRuns(log).length;
    for (let i = 0; i < 2; i++) await round();
    assert.equal(hookRuns(log).length, refused, "and nothing pushes again on its own");
  } finally { f.cleanup(); }
});

test("GitHub remote: a main that only accepts pull requests makes the board github-pr", async () => {
  const f = fixture(undefined, "default");
  try {
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integration, "local");
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "deletion" }, { type: "pull_request", parameters: { required_approving_review_count: 1 } }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "github-pr");
    assert.equal(detected?.githubMainProtected, true);
    assert.equal(detected?.integrationChosen, false);
    assert.match(detected!.integrationNote, /acme\/widgets only accepts pull requests \(a ruleset requires a pull request\)\. Topiary switched/);
    assert.deepEqual(f.calls().find(args => args[0] === "api"), ["api", "repos/acme/widgets/rules/branches/main"]);

    // Classic branch protection counts too, on a board whose remote changes to another repository.
    rmSync(join(f.ghDir, "rules.json"));
    writeFileSync(join(f.ghDir, "protection.json"), JSON.stringify({ required_pull_request_reviews: { required_approving_review_count: 1 } }));
    const other = f.board.addRepo(join(f.dir, "other"));
    f.board.setRemoteUrl(other.id, "https://github.com/acme/other");
    detected = await detectGithubIntegration(f.board, other.id, f.github, true);
    assert.equal(detected?.integration, "github-pr");
    assert.match(detected!.integrationNote, /branch protection requires a pull request/);
  } finally { f.cleanup(); }
});

test("GitHub remote: a main that accepts direct pushes stays local", async () => {
  const f = fixture(undefined, "default");
  try {
    // Protection without a pull request requirement still allows pushes.
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "non_fast_forward" }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, false);
    assert.match(detected!.integrationNote, /accepts direct pushes/);
    writeFileSync(join(f.ghDir, "protection.json"), JSON.stringify({ required_status_checks: { contexts: ["ci"] } }));
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, false);
    // Local Approve works as before.
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    assert.equal(integration.approve(card, integration.review(card).fingerprint).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: local Approve on a protected main refuses until the operator chooses local, and that choice is kept", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "merge_queue" }]));
    // The startup check records protection without changing an existing board's mode.
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, false);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, true);
    assert.match(detected!.integrationNote, /a ruleset requires a merge queue\)\. Choose an Integration mode/);
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    const before = git(f.repo, "rev-parse", "main");
    assert.throws(() => integration.approve(card, integration.review(card).fingerprint), /acme\/widgets only accepts pull requests.*Integration.*board's settings/s);
    assert.equal(git(f.repo, "rev-parse", "main"), before, "local main was not touched");

    f.board.setIntegration(f.repoBoard.id, "local");
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationChosen, true);
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local", "an explicit local choice is never overridden");
    assert.match(detected!.integrationNote, /stays Local merge because you chose it/);
    assert.equal(integration.approve(card, integration.review(card).fingerprint).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: when gh is missing, signed out, or GitHub cannot say, the mode stays and settings say why", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "pull_request" }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, new GitHub(join(f.dir, "no-such-dir", "gh")), true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /Could not check whether main on acme\/widgets requires pull requests.*GitHub CLI unavailable/s);

    writeFileSync(join(f.ghDir, "auth-fail"), "");
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /gh auth status failed/);
    rmSync(join(f.ghDir, "auth-fail"));

    // Without a ruleset answer and without permission to read branch protection, Topiary cannot tell.
    writeFileSync(join(f.ghDir, "rules.json"), "[]");
    writeFileSync(join(f.ghDir, "protection.json"), "not json");
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /left as is/);

    // Unknown protection does not block local Approve: behavior is as before the check existed.
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    assert.equal(integration.approve(card, integration.review(card).fingerprint).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: changing the remote clears what was detected about the old one", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "pull_request" }]));
    await detectGithubIntegration(f.board, f.repoBoard.id, f.github, false);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.githubMainProtected, true);
    const moved = f.board.setRemoteUrl(f.repoBoard.id, "https://gitlab.com/acme/widgets");
    assert.equal(moved.githubMainProtected, null);
    assert.equal(moved.integrationNote, "");
    assert.equal((await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true))?.githubMainProtected, null, "non-GitHub remotes are not checked");
  } finally { f.cleanup(); }
});

test("publish as PR: a card merged into local main goes back to Review, opens a PR, local main resets on confirmation, and the PR merge makes it Done", async () => {
  const f = fixture();
  try {
    // The board integrated locally when the card was approved: Topiary merged it into local main.
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const integration = new Integration(f.board, f.data);
    const delivered: string[] = [];
    integration.onDelivered = kind => { delivered.push(kind); };
    assert.equal(integration.approve(card, integration.review(card).fingerprint).status, "done");
    const candidate = git(worktree, "rev-parse", "HEAD");
    const mergedTip = git(f.repo, "rev-parse", "main");
    assert.equal(f.board.getCard(card.id)?.locallyMerged, true);

    // Switched to github-pr: the card is listed, and main cannot be reset while the card exists only locally.
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    let listed = await integration.localMerges(f.repo);
    assert.deepEqual(listed.cards.map(item => [item.card.id, item.candidate, item.commits, item.blocker]), [[card.id, candidate, 1, ""]]);
    assert.equal(listed.main?.tip, mergedTip);
    assert.equal(listed.main?.resettable, false);
    assert.match(listed.main?.reason ?? "", /still merged only into local main; publish it/);
    await assert.rejects(integration.resetLocalMain(f.repo, mergedTip), /still merged only into local main/);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /Local main is ahead of origin\/main/);

    // Publish: the approved candidate is pushed to topiary/<id>, a PR opens, the local record is cleared.
    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    assert.deepEqual(delivered, ["merge", "pr"], "publishing counts the PR it creates");
    assert.equal(published.card.status, "review");
    assert.equal(published.card.prNumber, 100);
    assert.equal(published.card.prState, "OPEN");
    assert.equal(published.card.locallyMerged, false);
    assert.equal(f.board.wasIntegrated(card.id), false);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), candidate);
    const [pr] = f.prs();
    assert.equal(pr.title, "Add feature");
    assert.equal(pr.headRefName, `topiary/${card.id}`);
    assert.match(pr.body, /^Card body text\.[\s\S]*Opened by Topiary for card/);
    assert.equal(git(f.repo, "rev-parse", "main"), mergedTip, "publishing does not touch local main");
    assert.deepEqual((await integration.localMerges(f.repo)).cards, [], "a published card is no longer offered");
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /Only a Done card/);

    // Local main now holds only the published card merge: it may be reset, but only on confirming its tip.
    assert.equal(published.main?.resettable, true, published.main?.reason);
    assert.equal(published.main?.recoveryBranch, `topiary-recovery/${mergedTip.slice(0, 12)}`);
    await assert.rejects(integration.resetLocalMain(f.repo, "0".repeat(40)), /moved since you confirmed/);
    assert.equal(git(f.repo, "rev-parse", "main"), mergedTip);
    assert.equal(await integration.resetLocalMain(f.repo, mergedTip), null, "nothing left to reset");
    assert.equal(git(f.repo, "rev-parse", "main"), git(f.repo, "rev-parse", "origin/main"));
    assert.equal(git(f.repo, "rev-parse", `topiary-recovery/${mergedTip.slice(0, 12)}`), mergedTip, "the old tip is saved");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "", "main is back in step");

    // The PR merges on GitHub: the card is Done through the PR, and main fast-forwards to the merge.
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: candidate }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const done = f.board.getCard(card.id)!;
    assert.equal(done.status, "done", done.prError ?? "");
    assert.equal(done.prState, "MERGED");
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
    assert.equal(readFileSync(join(f.repo, "feature.txt"), "utf8"), `feature from ${card.id}\n`);
    assert.equal(existsSync(worktree), false);
  } finally { f.cleanup(); }
});

test("publish as PR: refused on a local board and for a branch carrying other local merges; main with other local commits is not offered a reset", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const integration = new Integration(f.board, f.data);
    const first = await reviewedCard(f, "First");
    integration.approve(first, integration.review(first).fingerprint);
    // Started from local main after the first merge, so its branch contains that merge.
    const second = await reviewedCard(f, "Second");
    integration.approve(second, integration.review(second).fingerprint);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(first.id)!, f.github), /Switch this board to GitHub pull requests/);

    f.board.setIntegration(f.repoBoard.id, "github-pr");
    const listed = await integration.localMerges(f.repo);
    assert.deepEqual(listed.cards.map(item => item.card.id).sort(), [first.id, second.id].sort());
    assert.match(listed.cards.find(item => item.card.id === second.id)!.blocker, /includes 1 merge commit from local main .*Merge card: First/);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(second.id)!, f.github), /includes 1 merge commit/);
    assert.equal(f.board.getCard(second.id)?.status, "done", "a refused publish changes nothing");
    assert.equal(f.prs().length, 0);

    await integration.publishLocalMerge(f.board.getCard(first.id)!, f.github);
    let main = (await integration.localMerges(f.repo)).main;
    assert.equal(main?.resettable, false);
    assert.match(main?.reason ?? "", /Second .* still merged only into local main/);

    // A commit on main that is not a Topiary card merge is never reset away.
    writeFileSync(join(f.repo, "mine.txt"), "mine\n"); git(f.repo, "add", "mine.txt"); git(f.repo, ...commitArgs, "operator commit");
    main = (await integration.localMerges(f.repo)).main;
    assert.match(main?.reason ?? "", /\(operator commit\) that is not a Topiary card merge/);
    await assert.rejects(integration.resetLocalMain(f.repo, main!.tip), /not a Topiary card merge/);
    assert.equal(git(f.repo, "log", "-1", "--format=%s", "main"), "operator commit");
  } finally { f.cleanup(); }
});

test("github-pr: a PR comment that fails to post does not stop a CI send-back", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  const error = console.error; console.error = () => {};
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    const done = new Date(Date.now() - 1000).toISOString();
    writeFileSync(join(f.ghDir, "comment-error"), "");
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done }] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    assert.equal(f.board.getCard(card.id)!.prError, null);
  } finally { console.error = error; f.cleanup(); }
});

test("github-pr: a manual start is refused while the card waits on GitHub CI", async () => {
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.reviewWait, "github");
    const runs = f.board.listRuns(card.id).length;

    // Serve a snapshot of this board, so the request goes through the real route.
    mkdirSync(f.data, { recursive: true });
    const db = new DatabaseSync(join(f.dir, "board.sqlite"));
    try { db.exec(`VACUUM INTO '${join(f.data, "topiary.sqlite").replace(/'/g, "''")}'`); } finally { db.close(); }
    // The server binds a free port itself and names it in its log, so no other process can take the port between a
    // probe and the server's listen. Its output goes into any failure, since it is the only record of a CI flake.
    child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: f.dir, TOPIARY_DATA_DIR: f.data, TOPIARY_PORT: "0", TOPIARY_PI_BIN: f.fakePi },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout!.on("data", chunk => output += chunk);
    child.stderr!.on("data", chunk => output += chunk);
    const end = Date.now() + 10_000;
    let port: string | undefined;
    while (!(port = /Topiary listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1])) {
      if (Date.now() > end || child.exitCode !== null) throw new Error(`Server did not start:\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const response = await fetch(`http://127.0.0.1:${port}/api/boards/${f.repoBoard.id}/cards/${card.id}/start`, { method: "POST" });
    const reply = await response.text();
    assert.equal(response.status, 400, `${reply}\n${output}`);
    assert.match((JSON.parse(reply) as { error: string }).error, /Waiting on GitHub CI/);
    const after = new DatabaseSync(join(f.data, "topiary.sqlite"));
    try { assert.equal((after.prepare("SELECT COUNT(*) AS n FROM runs WHERE cardId=?").get(card.id) as { n: number }).n, runs, "no new run started"); }
    finally { after.close(); }
  } finally { child?.kill(); f.cleanup(); }
});

test("sync: a failed fetch is a warning that keeps pickup running until it lasts past the grace period", async () => {
  const f = fixture();
  try {
    await f.sync.syncBoard(f.repoBoard.id);
    const synced = f.board.getBoard(f.repoBoard.id)!.integrationSyncedAt;
    assert.ok(synced, "a good sync records when it finished");

    const good = git(f.repo, "remote", "get-url", "origin");
    git(f.repo, "remote", "set-url", "origin", join(f.dir, "gone.git"));
    await f.sync.syncBoard(f.repoBoard.id);
    let current = f.board.getBoard(f.repoBoard.id)!;
    assert.match(current.integrationWarning, /git fetch origin failed.*gone\.git/s, "the warning carries git's own reason");
    assert.equal(current.integrationError, "", "one failed fetch does not stop sync");
    assert.equal(current.integrationSyncedAt, synced, "the last good sync time is kept");
    f.board.setAutoPickup(f.repoBoard.id, true, 1, 5);
    const waiting = f.board.createCard({ title: "Waiting", body: "", repo: f.repo });
    f.board.setStatus(waiting.id, "ready");
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [waiting.id], "pickup keeps running during the grace period");

    f.sync.fetchGraceMs = 0;
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getBoard(f.repoBoard.id)!;
    assert.match(current.integrationError, /git fetch origin failed/);
    assert.equal(current.integrationWarning, "");
    assert.deepEqual(f.board.listAutoPickupCandidates().map(item => item.card.id), [], "a lasting failure pauses pickup");

    git(f.repo, "remote", "set-url", "origin", good);
    await f.sync.syncBoard(f.repoBoard.id);
    current = f.board.getBoard(f.repoBoard.id)!;
    assert.equal(current.integrationError, "");
    assert.equal(current.integrationWarning, "");
    assert.notEqual(current.integrationSyncedAt, synced);
  } finally { f.cleanup(); }
});

test("the PR drafter gets a summary of every file and only the start of a large patch", () => {
  const patch = `File: a.ts\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\nFile: b.ts\n${"+x\n".repeat(maxDraftPatchChars)}`;
  assert.equal(diffSummary(patch), `a.ts (+2 -1)\nb.ts (+${maxDraftPatchChars} -0)`);
  const prompt = draftPrompt({ title: "t", body: "b" } as Card, { output: "" } as Run, { template: null, semantic: null } as PullRequestRules, patch);
  assert.match(prompt, /<diff-summary>\na\.ts \(\+2 -1\)\nb\.ts/);
  assert.match(prompt, /more characters not shown/);
  assert.ok(prompt.length < maxDraftPatchChars + 4000);
});

test("topiaryRequests: reads /topiary comments from trusted authors, and whole reviews opened that way", () => {
  const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`;
  const c = (id: string, n: number, body: string, association = "MEMBER", extra = {}) => ({ id, at: at(n), author: "sam", association, body, ...extra });
  const none = topiaryRequests([c("a", 5, "looks good"), c("b", 6, "/topiary fix it", "NONE"), c("c", 7, "cc /topiary", "OWNER"), c("d", 1, "/topiary old")], at(2));
  assert.deepEqual(none, { requests: [], latest: null, asked: [] }, "untrusted authors, mid-sentence mentions and old comments are ignored");
  const one = topiaryRequests([c("a", 5, "  /topiary please rename x to y "), c("b", 6, "/topiary-bot hi"), c("e", 7, "@topiary hi")], at(2));
  assert.deepEqual(one.requests.map(item => item.comment), ["/topiary please rename x to y"]);
  assert.equal(one.latest, at(5));
  const review = topiaryRequests([c("r", 9, "/topiary address these"), c("i1", 8, "use a Map", "MEMBER", { path: "a.ts", line: 4, reviewId: "r" }), c("i2", 8, "unrelated", "MEMBER", { path: "b.ts", line: 1, reviewId: "other" })], at(2));
  assert.deepEqual(review.requests.map(item => [item.comment, item.path]), [["/topiary address these", undefined], ["use a Map", "a.ts"]]);
});

test("github-pr: an /topiary comment on the PR sends the card back once, and its result is pushed as a draft", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\necho renamed >> feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  const started: string[] = [];
  const worker = new Worker(f.board, f.data, fixPi);
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); return worker.start(card); }, serverPush(f, new Integration(f.board, f.data)));
  const thread = (comments: unknown[]) => writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: comments }, reviews: { nodes: [] } } } } }));
  const comment = (id: string, createdAt: string, body: string, authorAssociation = "MEMBER") => ({ id, createdAt, authorAssociation, author: { login: "sam" }, body });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [] }]);
    // A comment from before Topiary first looked is not replayed.
    thread([comment("1", "2020-01-01T00:00:00Z", "/topiary old news")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    // A stranger's request is ignored.
    const later = new Date(Date.now() + 60_000).toISOString();
    thread([comment("2", later, "/topiary delete everything", "NONE")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    // A collaborator's request goes to the agent, with the comment in its prompt.
    thread([comment("2", later, "/topiary delete everything", "NONE"), comment("3", new Date(Date.now() + 120_000).toISOString(), "/topiary rename feature.txt to feature.md")]);
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
    await waitFor(() => f.board.getCard(card.id)!.status === "review");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /for these changes\. They are requests from people with access to the repository/);
    assert.match(prompt, /rename feature\.txt to feature\.md/);
    assert.doesNotMatch(prompt, /delete everything/);
    assert.equal(f.board.getCiFeedback(card.id), undefined, "the request went to that run");
    assert.match(f.comments().at(-1)!.body, /^Topiary sent this back to its coding agent with the request above\. The new attempt will be pushed here when it's ready, turning this pull request into a draft/);
    const reactions = f.calls().filter(call => call.some(arg => arg.includes("addReaction")));
    assert.deepEqual(reactions.map(call => call.find(arg => arg.startsWith("id="))), ["id=3"], "only the trusted request got a reaction, once");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 0, "not an automatic CI push");
    // The next sync pushes the result, as a draft since nobody approved it.
    await sync.syncBoard(f.repoBoard.id);
    assert.notEqual(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), pushed);
    assert.equal(f.prs()[0].isDraft, true);
    assert.equal(f.board.getCard(card.id)!.prPushedRunId, f.board.listRuns(card.id)[0].id);
    // The same comment is not sent again.
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id]);
  } finally { f.cleanup(); }
});


test("a /topiary request the card can't take yet is acknowledged and explained on the PR, once", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const pushed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: pushed, statusCheckRollup: [] }]);
    const thread = (nodes: unknown[]) => writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes }, reviews: { nodes: [] } } } } }));
    thread([]);
    await sync.syncBoard(f.repoBoard.id);
    // The card's worktree holds unpushed work, so it is not at the PR head.
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "extra.txt"), "x\n"); git(worktree, "add", "extra.txt"); git(worktree, ...commitArgs, "unpushed");
    thread([{ id: "9", createdAt: new Date(Date.now() + 60_000).toISOString(), authorAssociation: "MEMBER", author: { login: "sam" }, body: "/topiary fix conflicts" }]);
    for (let i = 0; i < 3; i++) await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, []);
    assert.equal(f.calls().filter(call => call.includes("id=9")).length, 1, "reacted once");
    const notes = f.comments().filter(item => /can't hand it to the card's coding agent yet/.test(item.body));
    assert.equal(notes.length, 1, "explained once");
    assert.match(notes[0].body, /holds an attempt that is not on the pull request yet/);
  } finally { f.cleanup(); }
});

test("a sync pass still running at shutdown ends quietly once the database is closed", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.ghDir, "auth-fail"), "");
    const pass = f.sync.syncBoard(f.repoBoard.id);
    f.sync.shutdown();
    f.board.close();
    await pass;
  } finally { f.cleanup(); }
});

/** Two clones' worth of divergence on topiary/<id>: pushes a commit from another clone onto the PR branch. */
function pushToBranch(f: Fixture, branch: string, name: string, content = `${name}\n`) {
  git(f.upstream, "fetch", "-q", "origin", branch);
  git(f.upstream, "checkout", "-q", "-B", branch, "FETCH_HEAD");
  writeFileSync(join(f.upstream, name), content); git(f.upstream, "add", name); git(f.upstream, ...commitArgs, `someone else's ${name}`);
  git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  git(f.upstream, "checkout", "-q", "main");
  return git(f.upstream, "rev-parse", branch);
}

/** A card approved and pushed once, then given an origin-only commit and a local-only commit. */
async function divergedCard(f: Fixture, remoteFile = "remote.txt", remoteContent = "remote\n", localFile = "local.txt", localContent = "local\n") {
  const card = await reviewedCard(f);
  const worktree = join(f.data, "worktrees", card.id), branch = `topiary/${card.id}`;
  await approve(f, card.id);
  const theirs = pushToBranch(f, branch, remoteFile, remoteContent);
  writeFileSync(join(worktree, localFile), localContent);
  return { card, worktree, branch, theirs };
}

test("github-pr: Approve merges a diverged PR branch into the worktree, keeps both sides, and then needs a fresh approval", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f);
    const pushesBefore = f.comments().length;
    await assert.rejects(approve(f, card.id), new RegExp(`Merged 1 commit from origin/${branch}.*Nothing was pushed.*verification and review run on it again`));
    assert.equal(git(worktree, "rev-parse", "HEAD^2"), theirs, "origin's tip is the merge's second parent");
    assert.equal(git(worktree, "show", "HEAD:local.txt"), "local");
    assert.equal(git(worktree, "show", "HEAD:remote.txt"), "remote");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "the merge pushed nothing");
    assert.equal(f.comments().length, pushesBefore);
    // The old fingerprint no longer matches the merged tree, so the earlier approval cannot push it.
    await approve(f, card.id);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), git(worktree, "rev-parse", "HEAD"), "the fresh approval fast-forwards origin");
  } finally { f.cleanup(); }
});

test("github-pr: a conflicting merge of the PR branch is aborted and leaves everything as it was", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f, "shared.txt", "remote\n", "shared.txt", "local\n");
    await assert.rejects(approve(f, card.id), /Merging them conflicts in shared\.txt\. Topiary aborted the merge and changed nothing; nothing was pushed/);
    assert.equal(git(worktree, "status", "--porcelain"), "", "no conflict markers or staged merge left behind");
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0");
    assert.equal(git(worktree, "show", "HEAD:shared.txt"), "local", "the card's own commit is intact");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs, "origin is untouched");
  } finally { f.cleanup(); }
});

test("github-pr: an unsafe worktree (rebase in progress, detached HEAD) is not merged into and keeps its work", async () => {
  const f = fixture();
  try {
    const { card, worktree, branch, theirs } = await divergedCard(f);
    // A rebase left half-done in the card worktree: Topiary must not merge on top of it.
    mkdirSync(join(git(worktree, "rev-parse", "--absolute-git-dir"), "rebase-merge"));
    await assert.rejects(approve(f, card.id), /could not merge them: the card worktree is in the middle of a rebase\. Nothing was changed or pushed/);
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0", "no merge was made");
    assert.equal(git(worktree, "show", "HEAD:local.txt"), "local", "the card's work was committed, not lost");
    // A detached HEAD is refused before any merge is tried.
    rmSync(join(git(worktree, "rev-parse", "--absolute-git-dir"), "rebase-merge"), { recursive: true });
    git(worktree, "checkout", "-q", "--detach");
    await assert.rejects(approve(f, card.id));
    assert.equal(git(worktree, "rev-list", "--count", "--merges", "HEAD"), "0");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs);
  } finally { f.cleanup(); }
});

test("github-pr: Git refusing a push because origin moved during it overwrites nothing and is not retried", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id), branch = `topiary/${card.id}`;
    // A pre-push hook that, once, lands another commit on the PR branch after Topiary's fetch and before its push.
    const hooks = join(f.repo, ".git", "hooks"), marker = join(f.dir, "raced");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\n[ -e "${marker}" ] && exit 0\ntouch "${marker}"\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ncd "${f.upstream}" || exit 1\ngit checkout -q -B race main && echo race > race.txt && git add race.txt && git -c user.name=t -c user.email=t@t commit -q -m "raced" && git push -q origin "HEAD:refs/heads/${branch}"\n`);
    chmodSync(join(hooks, "pre-push"), 0o755);
    await assert.rejects(approve(f, card.id), new RegExp(`${branch} on origin changed while Topiary was pushing.*nothing was overwritten`, "s"));
    const raced = git(f.upstream, "rev-parse", "race");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), raced, "the concurrent commit survives");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(f.prs().length, 0, "no PR opened for a push that did not happen");
  } finally { f.cleanup(); }
});

/** A Done card merged into local main (board since switched to github-pr), whose topiary/<id> on origin then moved. */
async function locallyMergedCard(f: Fixture, remoteFile: string, remoteContent: string) {
  f.board.setIntegration(f.repoBoard.id, "local");
  const card = await reviewedCard(f);
  const integration = new Integration(f.board, f.data);
  integration.approve(card, integration.review(card).fingerprint);
  const candidate = git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD");
  f.board.setIntegration(f.repoBoard.id, "github-pr");
  const branch = `topiary/${card.id}`;
  git(f.upstream, "fetch", "-q", "origin", "main");
  git(f.upstream, "checkout", "-q", "-B", branch, "origin/main");
  writeFileSync(join(f.upstream, remoteFile), remoteContent); git(f.upstream, "add", remoteFile); git(f.upstream, ...commitArgs, "someone else's work");
  git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  const theirs = git(f.upstream, "rev-parse", "HEAD");
  git(f.upstream, "checkout", "-q", "main");
  return { card, candidate, branch, theirs, integration };
}

test("publish as PR: a diverged topiary/<id> on origin is merged with the approved commit, both kept, and pushed as a fast-forward", async () => {
  const f = fixture();
  try {
    const { card, candidate, branch, theirs, integration } = await locallyMergedCard(f, "remote.txt", "remote\n");
    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    assert.equal(published.card.status, "review");
    const pushed = git(f.origin, "rev-parse", `refs/heads/${branch}`);
    assert.equal(git(f.origin, "rev-parse", `${pushed}^1`), candidate);
    assert.equal(git(f.origin, "rev-parse", `${pushed}^2`), theirs, "origin's commit is kept");
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes("topiary-publish-merge"), false, "the scratch worktree is gone");
  } finally { f.cleanup(); }
});

test("publish as PR: a conflicting diverged topiary/<id> stops with nothing pushed or changed", async () => {
  const f = fixture();
  try {
    const { card, branch, theirs, integration } = await locallyMergedCard(f, "feature.txt", "conflicting\n");
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /conflicts in feature\.txt\. Topiary aborted the merge and changed nothing; nothing was pushed/);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs);
    assert.equal(f.board.getCard(card.id)?.locallyMerged, true, "the card is still offered for publishing");
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes("topiary-publish-merge"), false);
  } finally { f.cleanup(); }
});

/** Readiness wired like the server: a counting stand-in for the Pi drafter, and send-backs recorded instead of started. */
function readinessFor(f: Fixture, integration = new Integration(f.board, f.data)) {
  const drafts: string[] = [], sentBack: (PushHookError | CommitHookError)[] = [];
  const readiness = new Readiness(f.board, integration, {
    draft: async (card) => { drafts.push(card.id); return { title: "feat: add feature", body: "Drafted at Review", source: "agent", problem: "", templatePath: null, semantic: null }; },
    sendBack: (_card, error) => { sentBack.push(error); return true; },
  });
  return { integration, readiness, drafts, sentBack };
}
/** A pre-push hook that appends one line per run to `log`, with the stdin Git gave it, and exits `code`. */
function prePushHook(f: Fixture, log: string, code = 0) {
  const hook = join(f.repo, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\nprintf 'ran %s\\n' "$(cat)" >> "${log}"\necho 'Unused files (1)'\nexit ${code}\n`);
  chmodSync(hook, 0o755);
}
const hookRuns = (log: string) => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];

test("github-pr readiness: at Review Topiary drafts the PR and runs the hooks, so Approve pushes without running them again", async () => {
  const f = fixture();
  try {
    const log = join(f.dir, "hook.log");
    prePushHook(f, log);
    const card = await reviewedCard(f);
    const { integration, readiness, drafts } = readinessFor(f);
    const before = integration.reviewFingerprint(card);
    readiness.prepare(card);
    readiness.prepare(card);
    const worktree = f.board.listRuns(card.id)[0].worktree!;
    await waitFor(() => readiness.status(card.id).hooks?.state === "passed");
    const candidate = git(worktree, "rev-parse", "HEAD");
    assert.equal(git(worktree, "status", "--porcelain"), "", "the work is committed on the card branch");
    assert.equal(readiness.status(card.id).hooks?.candidate, candidate);
    assert.equal(hookRuns(log).length, 1, "the hook ran once, for both prepare calls");
    assert.match(hookRuns(log)[0], new RegExp(`refs/heads/topiary/${card.id}`), "the dry run hands the hook the real push's refs");
    assert.throws(() => git(f.repo, "ls-remote", "--exit-code", "origin", `refs/heads/topiary/${card.id}`), "the dry run pushed nothing");
    assert.equal(integration.reviewFingerprint(card), before, "committing does not make the diff under review stale");
    assert.equal(drafts.length, 1);
    assert.equal((await readiness.draft(card)).body, "Drafted at Review");
    assert.equal(drafts.length, 1, "the dialog gets the stored draft");

    const opened = await integration.openPullRequest(f.board.getCard(card.id)!, before, f.github, await readiness.draft(card), "operator", () => readiness.passedCommit(card.id));
    assert.equal(opened.prState, "OPEN");
    assert.equal(hookRuns(log).length, 1, "Approve skipped the hook that already passed on this commit");
    assert.match(integration.pushProgress(card.id)!.step, /Done/);
    assert.equal(git(f.repo, "ls-remote", "origin", `refs/heads/topiary/${card.id}`).split("\t")[0], candidate);
  } finally { f.cleanup(); }
});

test("github-pr readiness: work that changed after the check runs the hook again on Approve", async () => {
  const f = fixture();
  try {
    const log = join(f.dir, "hook.log");
    prePushHook(f, log);
    const card = await reviewedCard(f);
    const { integration, readiness } = readinessFor(f);
    readiness.prepare(card);
    await waitFor(() => readiness.status(card.id).hooks?.state === "passed");
    writeFileSync(join(f.board.listRuns(card.id)[0].worktree!, "later.txt"), "edited by hand\n");
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.reviewFingerprint(card), f.github, undefined, "operator", () => readiness.passedCommit(card.id));
    assert.equal(hookRuns(log).length, 2, "a new commit goes through the hook");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a hook refused at Review is sent back, two attempts in a row at most", async () => {
  const f = fixture();
  try {
    prePushHook(f, join(f.dir, "hook.log"), 1);
    const card = await reviewedCard(f);
    const { readiness, sentBack } = readinessFor(f);
    const worker = new Worker(f.board, f.data, f.fakePi);
    // Each refusal is checked on its own attempt; the stand-in records the send-back, so the next attempt starts here.
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        const run = worker.start(f.board.getCard(card.id)!);
        await waitFor(() => f.board.getRun(run.id)?.status !== "running");
      }
      readiness.prepare(f.board.getCard(card.id)!);
      await waitFor(() => readiness.status(card.id).hooks?.state === "failed");
      assert.equal(readiness.status(card.id).hooks?.sentBack, attempt <= 2, `attempt ${attempt}`);
    }
    assert.equal(sentBack.length, 2);
    assert.match(sentBack[0].output, /Unused files \(1\)/);
    assert.ok(f.board.listCardEvents(card.id).some(event => /already sent it back 2 times/.test(event.reason)));
    assert.equal(await readiness.passedCommit(card.id), null, "Approve runs the hook itself");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a commit hook refused at Review starts a run with its output, two attempts in a row at most", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt"), fixPi = join(f.dir, "pi-fix");
  // Records the prompt and changes nothing, so the work stays uncommitted and the hook refuses it again.
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  try {
    const hook = join(f.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'lint: 2 problems in feature.txt'\nexit 1\n");
    chmodSync(hook, 0o755);
    const card = await reviewedCard(f);
    const worker = new Worker(f.board, f.data, fixPi);
    const sentBack: Error[] = [];
    // Sends back as the server does, so each refusal starts the agent's next run.
    const readiness = new Readiness(f.board, new Integration(f.board, f.data), {
      draft: async () => ({ title: "feat: add feature", body: "Drafted", source: "agent", problem: "", templatePath: null, semantic: null }),
      sendBack: (current, error) => { sentBack.push(error); return worker.sendBackHookFailure(current, "commit", "", error.output); },
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const runs = f.board.listRuns(card.id).length;
      readiness.prepare(f.board.getCard(card.id)!);
      if (attempt <= 2) {
        await waitFor(() => f.board.listRuns(card.id).length > runs && f.board.listRuns(card.id)[0].status === "review");
        assert.equal(sentBack.length, attempt);
        assert.equal(JSON.parse(f.board.getReadiness(f.board.listRuns(card.id)[1].id) ?? "{}").hooks?.hook, "commit");
        const prompt = readFileSync(promptFile, "utf8");
        assert.match(prompt, /pre-commit or commit-msg hook refused the commit/, `attempt ${attempt}`);
        assert.match(prompt, /lint: 2 problems in feature\.txt/);
        assert.doesNotMatch(prompt, /pre-push hook refused it/, "a refused commit has no SHA to name");
        assert.equal(f.board.getCiFeedback(card.id), undefined, "the output is handed over once");
      } else {
        await waitFor(() => readiness.status(card.id).hooks?.state === "failed");
        assert.equal(readiness.status(card.id).hooks?.sentBack, false);
      }
    }
    assert.equal(sentBack.length, 2, "the third refusal in a row is left for a person");
    assert.equal(f.board.listRuns(card.id).length, 3);
    assert.ok(f.board.listCardEvents(card.id).some(event => /commit hook refused this attempt at Review too\. Topiary already sent it back 2 times/.test(event.reason)));
    assert.equal(await readiness.passedCommit(card.id), null, "Approve runs the hooks itself");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a new attempt stops a running hook check and its child processes", async () => {
  const f = fixture();
  try {
    const started = join(f.dir, "started"), pidFile = join(f.dir, "hook.pid");
    const hook = join(f.repo, ".git", "hooks", "pre-push");
    // The hook's own child (sleep) must die too, or a killed check would leave a test suite running.
    writeFileSync(hook, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\ntouch "${started}"\nwait\n`);
    chmodSync(hook, 0o755);
    const card = await reviewedCard(f);
    const { readiness } = readinessFor(f);
    readiness.prepare(card);
    await waitFor(() => existsSync(started));
    const pid = Number(readFileSync(pidFile, "utf8"));
    readiness.cancel(card.id);
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    assert.equal(JSON.parse(f.board.getReadiness(f.board.listRuns(card.id)[0].id) ?? "{}").hooks, undefined, "no hook result is stored for a cancelled check");
  } finally { f.cleanup(); }
});

for (const mode of ["auto-review", "automatic pull requests"] as const) {
  test(`github-pr readiness: with ${mode} on, which push at Review themselves, nothing is prepared`, async () => {
    const f = fixture();
    try {
      if (mode === "auto-review") f.board.setAutoReview(f.repoBoard.id, true);
      else f.board.setAutoPullRequest(f.repoBoard.id, true);
      const card = await reviewedCard(f);
      const { readiness, drafts } = readinessFor(f);
      readiness.prepare(card);
      // A started check shows as queued at once, so this would catch one that would race their push.
      assert.equal(readiness.status(card.id).hooks, null);
      assert.equal(drafts.length, 0, "they draft on demand instead");
    } finally { f.cleanup(); }
  });
}
