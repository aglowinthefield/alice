import type { DatabaseSync } from "node:sqlite";

/**
 * Review again (see `Board.reviewAgain`). `auto_review_jobs.noVerdict` is 1 when the agent reviewer stopped before
 * giving a verdict, so a person may queue the same work for another review. `retry` is the stopped review such a
 * queued review repeats (its fingerprint, details and times, as JSON): the reviewer checks the work against it before Pi
 * starts, and a cancelled retry restores it.
 *
 * Older reviews are backfilled only from the hand-off Topiary wrote for a reviewer failure (time or output limit,
 * crash, unusable reply), which it never wrote after a verdict. The "Topiary hit an error" hand-off is left alone:
 * it also follows an approval whose pull request could not be drafted or pushed.
 */
export default function reviewAgain(db: DatabaseSync): void {
  db.exec(`ALTER TABLE auto_review_jobs ADD COLUMN noVerdict INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE auto_review_jobs ADD COLUMN retry TEXT NOT NULL DEFAULT '';
    UPDATE auto_review_jobs SET noVerdict=1 WHERE state='needs_human'
      AND handoff='The agent review stopped before a verdict: the agent reviewer failed or gave no usable verdict';`);
}
