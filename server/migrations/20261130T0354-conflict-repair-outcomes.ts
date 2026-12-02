import type { DatabaseSync } from "node:sqlite";

// Failed-only counting of pull request conflict repairs. conflictRepairFailures counts the repairs that did not resolve
// their conflict; conflictRepairRunId is the run holding the card's repair until its outcome is recorded, and
// conflictRepairMain the main tip that run was told to merge. Existing cards start with no failures, so a pull request
// stopped after three repairs under the old count is repaired again.
export default function conflictRepairOutcomes(db: DatabaseSync): void {
  db.exec(`ALTER TABLE cards ADD COLUMN conflictRepairFailures INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE cards ADD COLUMN conflictRepairRunId TEXT;
    ALTER TABLE cards ADD COLUMN conflictRepairMain TEXT;`);
}
