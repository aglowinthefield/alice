---
domain: delivery
owner: Tom
status: confirmed
---

## Scope

Getting finished work merged: agent review (\`server/auto-review.ts\`), Approve, merging and bringing branches up to date (\`server/integration.ts\`), pull requests, GitHub sync, CI fixes and conflict repair (\`server/github.ts\`, \`server/auto-pull-request.ts\`), and closing and reopening cards. Starting the runs those need belongs to runs.

## Invariants

What this domain refuses. Each id is written in full as `delivery/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | Only a person merges. On a local board the agent's approval is advice and the card waits for Approve; on a pull-request board Topiary pushes and opens the pull request, and the merge happens on GitHub. | [auto-review.ts:283](https://github.com/aglowinthefield/topiary/blob/main/server/auto-review.ts#L283), [integration.ts:972](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L972), [CHANGELOG.md:39](https://github.com/aglowinthefield/topiary/blob/main/CHANGELOG.md#L39) |
| I2 | A person's Approve, request changes and review comments act only on the snapshot they reviewed. If the worktree or main changed since, Topiary refuses and asks for a fresh diff, so nothing a person didn't see is merged or sent back. | [integration.ts:678](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L678), [integration.ts:988](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L988), [index.ts:791](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L791), [index.ts:801](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L801) |
| I3 | Topiary never deletes a card's unmerged work. Closing keeps its runs, worktree and branch, so Reopen brings it back; Topiary removes a card's worktree and branch only after its merge commit is on origin/main, or when a hook refused a worktree it had just created, before the agent started. | [board.ts:1403](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1403), [github.ts:497](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L497), [github.ts:505](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L505), [worker.ts:388](https://github.com/aglowinthefield/topiary/blob/main/server/worker.ts#L388) |
| I4 | Courtesies never block core work. A comment or reaction that only reports (progress, status, an acknowledgement) is logged when it fails, a failed telemetry call is dropped, and the merge or push carries on. A comment that drives the work, such as \`/trunk merge\`, is core work and fails loudly. | [github.ts:305](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L305), [github.ts:318](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L318), [integration.ts:955](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L955), [index.ts:444](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L444) |

## Proposed invariants

- One card has at most one open pull request. A squash merge on GitHub once led to a duplicate (card bf84a44b); promote once sync refuses to open a second.
- Approves into one repository's local main run one at a time, and each holds its card from before its first Git call. Approve awaits Git's hooks, filters and the push, so `Integration.inTurn` queues every Approve, Approve all and repaired-conflict merge per repository (two at once would merge onto the same main tip), and `Board.hold` makes run claims, closes, status changes, comments, agent reviews and dependent updates refuse or defer meanwhile. Each write to the repository root goes through `moveRootMain` (`server/root-main.ts`): files first with `read-tree -m -u`, then `refs/heads/main` by name and only from the tip it read, with the board's mode, the root's branch and main's tip rechecked with no await before each write, so no other branch moves and a mode change cannot authorize the merge. An unattended repair's blocker is rechecked there too (card 06f222e2). This is the `approve` hold the [lifecycle plan](../lifecycle.md) describes, kept in Board until that plan's `Lifecycle.begin` replaces it.
- Discrepancy with I1, shipped in #163: Topiary's automatic repair of a local card's conflict with main can merge into local main without any human Approve.
  - `Integration.checkReviewConflict` starts the repair run after another card merges, before a person has approved anything.
  - `Integration.mergeRepairedConflict` merges it once the agent reviewer approves with no checks for a person, if the repair changed only conflicted files.
  - Proposed exception to I1: allow that merge only under those conditions. A person decides whether to accept it or remove the behaviour; see [the lifecycle plan](../lifecycle.md), row L40.
- One push to a card's branch at a time: every push path takes one hold per card, which refuses a second push, a run start and a close. Promote once a test runs two pushes on one card at once; see [the lifecycle plan](../lifecycle.md) (rule N3).
- Topiary removes a card's worktree and branch only when the merge contains their current work (clean worktree, head and branch tip inside the merged PR's head). Promote once a test merges an older PR after a newer run; see [the lifecycle plan](../lifecycle.md) (rule N8).

## Standing questions

- Could this merge or push work no person approved? (I1, I2)
- Could this lose work a person hasn't merged? (I3)
- What happens when GitHub is slow, down, or reports a state that changed a second ago?

## Cost model

Reviews, CI fixes and conflict repairs are agent runs. Conflict repairs were a quarter of spend in late November 2026 (60 runs, $75 in 14 days), and each reviewer send-back is a full extra attempt plus another review, so a finding that isn't worth an attempt belongs in follow-ups.

## Key files

- `server/auto-review.ts`: the agent reviewer, its prompt and verdict.
- `server/integration.ts`: approve, merge, update from main.
- `server/github.ts`: pull request sync, CI fixes, conflict repair, comments.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build`.
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/auto-review.test.ts tests/github-pr*.test.ts tests/integration.test.ts`.
