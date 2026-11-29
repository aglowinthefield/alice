import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";

// Whose turn a pull-request card is follows the PR's draft state as GitHub last reported it: an open draft holding the
// newest attempt is the person's turn, and a ready one waits on GitHub.

function pullRequestBoard() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-draft-turn-"));
  const board = new Board(join(dir, "board.sqlite")), repo = join(dir, "repo"), repoBoard = board.addRepo(repo, false);
  board.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
  board.setIntegration(repoBoard.id, "github-pr");
  const card = board.createCard({ title: "Add feature", body: "Body.", repo });
  /** Runs one attempt to Review, as the worker would. */
  const attempt = () => {
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.attach(run.id, process.pid, join(dir, "worktree"));
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    return run;
  };
  const pr = (draft: boolean) => board.recordPullRequest(card.id, { number: 5, url: "https://github.com/acme/widgets/pull/5", state: "OPEN", checks: "passing", draft });
  return { board, repoBoard, card, attempt, pr, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a conflict repair pushed to a draft Topiary made leaves the card the person's turn, with Approve offered", () => {
  const f = pullRequestBoard();
  try {
    const first = f.attempt();
    f.board.recordPullRequestPush(f.card.id, first.id);
    f.board.recordPullRequestDraft(f.card.id, first.id);
    f.pr(true);
    assert.equal(f.board.getCard(f.card.id)!.reviewWait, null);
    // The repair is a new run, pushed by GitHub sync; the PR stays the draft it was.
    const repair = f.attempt();
    f.board.startCiFix(f.card.id, repair.id, "conflict");
    f.board.recordPullRequestPush(f.card.id, repair.id);
    const card = f.board.getCard(f.card.id)!;
    assert.equal(card.reviewWait, null, "still the person's turn");
    assert.equal(card.reviewAction, "pr_ready", "Approve is offered");
  } finally { f.close(); }
});

test("a reviewer hand-off draft marked ready on GitHub waits on GitHub, though the hand-off is still saved", async () => {
  const f = pullRequestBoard();
  try {
    f.board.setAutoReview(f.repoBoard.id, true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const run = f.attempt();
    f.board.beginAutoReview(f.card.id, run.id);
    f.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: copy", "", undefined, "The agent reviewer left this for a person:\n\nCheck the copy.");
    f.board.recordPullRequestPush(f.card.id, run.id);
    f.pr(true);
    assert.equal(f.board.getCard(f.card.id)!.reviewWait, null, "the draft is the person's turn");
    f.pr(false);
    assert.notEqual(f.board.autoReviewHandoff(run.id), null, "the hand-off is still saved");
    assert.equal(f.board.getCard(f.card.id)!.reviewWait, "github", "marked ready: it waits on GitHub");
  } finally { f.close(); }
});
