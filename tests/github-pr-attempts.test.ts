import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { Integration, PushHookError } from "../server/integration.js";
import { Readiness } from "../server/readiness.js";
import { AutoReview } from "../server/auto-review.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { GitHub, GitHubSync, PullRequestGoneError, PushHeld } from "../server/github.js";
import { fixture, type Fixture, git, commitArgs, waitFor, reviewedCard, approve, externalRow, pushToBranch, conflictingPr, prePushHook, hookRuns, serverPush } from "./github-pr-fixture.js";

// On a pull-request board every attempt of a card with an open PR goes to that PR without Approve: as a draft with the
// reviewer's findings unless the agent reviewer approved it, bound to that one PR, and never over someone else's push.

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
    assert.equal(f.status().filter(line => /conflicts with main at .* Topiary sent it back to its coding agent to merge main in/.test(line)).length, 1);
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
    assert.equal(g.status().filter(line => /pushed automatically without approval/.test(line)).length, 0);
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
