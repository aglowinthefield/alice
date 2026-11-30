import type { DatabaseSync } from "node:sqlite";

// Merge automatically (delivery/I5). It is on for every board, new and existing, except silk-remix, whose operator
// merges by hand. The runner runs this in one transaction, so an interrupted upgrade never leaves the column added
// with silk-remix still on.
export default function autoMerge(db: DatabaseSync): void {
  db.exec(`ALTER TABLE boards ADD COLUMN autoMergeEnabled INTEGER NOT NULL DEFAULT 1;
    UPDATE boards SET autoMergeEnabled=0 WHERE repo LIKE '%/silk-remix' OR repo LIKE '%\\silk-remix';
    -- The main commit whose failing checks paused automatic merging; empty when it is not paused.
    ALTER TABLE boards ADD COLUMN autoMergePausedSha TEXT NOT NULL DEFAULT '';
    -- The commit Topiary pushed for prPushedRunId, and a gh refusal as '<head> <error>'.
    ALTER TABLE cards ADD COLUMN prPushedSha TEXT;
    ALTER TABLE cards ADD COLUMN autoMergeRefusal TEXT;
    -- The Git tree the agent reviewer approved; empty for any other verdict.
    ALTER TABLE auto_review_jobs ADD COLUMN approvedTree TEXT NOT NULL DEFAULT '';`);
}
