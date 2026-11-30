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
| I1 | Retired, replaced by I5. It said only a person merges; on a pull-request board GitHub sync now merges an agent-approved PR under I5's conditions. | [auto-review.ts:283](https://github.com/aglowinthefield/topiary/blob/main/server/auto-review.ts#L283), [integration.ts:972](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L972), [CHANGELOG.md:39](https://github.com/aglowinthefield/topiary/blob/main/CHANGELOG.md#L39) |
| I2 | A person's Approve, request changes and review comments act only on the snapshot they reviewed. If the worktree or main changed since, Topiary refuses and asks for a fresh diff, so nothing a person didn't see is merged or sent back. | [integration.ts:678](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L678), [integration.ts:988](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L988), [index.ts:791](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L791), [index.ts:801](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L801) |
| I3 | Topiary never deletes a card's unmerged work. Closing keeps its runs, worktree and branch, so Reopen brings it back; Topiary removes a card's worktree and branch only after its merge commit is on origin/main and the merged PR head holds all of the card's local commits, or when a hook refused a worktree it had just created, before the agent started. | [board.ts:1403](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1403), [github.ts:497](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L497), [github.ts:505](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L505), [worker.ts:388](https://github.com/aglowinthefield/topiary/blob/main/server/worker.ts#L388), [github.ts:711](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L711) |
| I4 | Courtesies never block core work. A comment or reaction that only reports (progress, status, an acknowledgement) is logged when it fails, a failed telemetry call is dropped, and the merge or push carries on. A comment that drives the work, such as \`/trunk merge\`, is core work and fails loudly. | [github.ts:305](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L305), [github.ts:318](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L318), [integration.ts:955](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L955), [index.ts:444](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L444) |
| I5 | Topiary merges a pull request only when all of these hold, checked again just before the merge: the board has **Merge automatically** on; the agent reviewer approved the card's latest attempt at the exact tree of the PR head (a hand-off a person approved, or a review from before approved trees were kept, is not an approval); every check it left for a person is ticked; the head is the commit Topiary pushed for that attempt; the card has no local work beyond the head; and GitHub reports, live, that the PR targets main at that head, has no conflict, needs no merge queue, and its combined checks pass, while main's tip is not failing. A failing main tip pauses merging until a newer main commit passes. It runs `gh pr merge --squash --match-head-commit <head>`, never `--admin`, and claims the merge on the PR only after GitHub confirms Topiary's squash merge. A refusal goes on the card, that head is not tried again, and the PR waits for a person. On a local board the agent's approval is still advice and the card waits for Approve, except for Topiary's own conflict repair, which merges into local main once the reviewer approves it. | [github.ts:640](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L640), [github.ts:694](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L694), [github.ts:729](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L729), [github.ts:281](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L281), [auto-review.ts:399](https://github.com/aglowinthefield/topiary/blob/main/server/auto-review.ts#L399), [integration.ts:914](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L914) |

## Proposed invariants

- One card has at most one open pull request. A squash merge on GitHub once led to a duplicate (card bf84a44b); promote once sync refuses to open a second.

## Standing questions

- Could this push work no person approved, or merge work outside I5's conditions? (I2, I5)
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
