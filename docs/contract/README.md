# UD contract: Verdict

Topiary's copy of the Verdict schema and its fixtures from unconscious-development's `docs/contract/`. The UD folder is the one home of the contract; change it there first, then copy it here.

Copied from the draft on top of UD commit `589c61be1f5f82ddd26e07e3c1f86a07b0079651`, before UD committed `docs/contract/`. Replace this note with the UD commit once the contract lands there.

Topiary uses one part of it so far: each change in an agent reviewer's `request_changes` verdict is a Verdict `findings` item. `shared/findings.ts` checks reviewer output against that item, and `tests/review-findings.test.ts` checks the parser against `verdict.schema.json` and the fixtures.
