import type { DatabaseSync } from "node:sqlite";

// Identify existing boards by GitHub remote, not the name someone gave a local checkout.
export default function autoMerge(db: DatabaseSync): void {
  db.exec(`ALTER TABLE boards ADD COLUMN autoMergeEnabled INTEGER NOT NULL DEFAULT 1;
    -- The main commit whose failing checks paused automatic merging; empty when it is not paused.
    ALTER TABLE boards ADD COLUMN autoMergePausedSha TEXT NOT NULL DEFAULT '';
    -- The commit Topiary pushed for prPushedRunId, and a gh refusal as '<head> <error>'.
    ALTER TABLE cards ADD COLUMN prPushedSha TEXT;
    ALTER TABLE cards ADD COLUMN autoMergeRefusal TEXT;
    -- The Git tree the agent reviewer approved; empty for any other verdict.
    ALTER TABLE auto_review_jobs ADD COLUMN approvedTree TEXT NOT NULL DEFAULT '';`);
  const hold = db.prepare("UPDATE boards SET autoMergeEnabled=0 WHERE id=?");
  for (const board of db.prepare("SELECT id, remoteUrl FROM boards").all()) {
    const remote = String(board.remoteUrl).trim();
    const repo = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote)?.[1].toLowerCase();
    if (!repo || repo === "silkcx/silk-remix") hold.run(board.id);
  }
}
