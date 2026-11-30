import type { DatabaseSync } from "node:sqlite";

// Pull-request boards push every attempt to its card's open PR (see GitHubSync.pushAttempt in server/github.ts). Cards
// record the draft state GitHub last reported (prDraft), the attempt a draft Topiary made is for (prDraftRunId), and a
// PR head someone else pushed that the card's worktree lacks (prForeignHead). Findings comments that failed to post
// move from auto_review_jobs.handoffPending to their own table, bound to the PR they were written for ('' repo: the
// board's own), so a note that no one reviewed an attempt can wait too, and a PR the card links later never gets them.
export default function openPrAttempts(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN prDraftRunId TEXT;
    ALTER TABLE cards ADD COLUMN prDraft INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE cards ADD COLUMN prForeignHead TEXT;
    CREATE TABLE pending_pr_comments (runId TEXT PRIMARY KEY, cardId TEXT NOT NULL, repo TEXT NOT NULL, prNumber INTEGER NOT NULL, body TEXT NOT NULL, createdAt TEXT NOT NULL);
    INSERT INTO pending_pr_comments SELECT j.runId, j.cardId, '', c.prNumber, j.handoff, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM auto_review_jobs j JOIN cards c ON c.id=j.cardId WHERE j.handoffPending=1 AND c.prNumber IS NOT NULL AND j.handoff<>'';
    UPDATE auto_review_jobs SET handoffPending=0 WHERE handoffPending=1;`);
}
