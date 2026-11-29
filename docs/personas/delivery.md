---
domain: delivery
owner: Tom
status: draft
---

## Scope

Getting finished work merged: agent review (\`server/auto-review.ts\`), Approve, merging and bringing branches up to date (\`server/integration.ts\`), pull requests, GitHub sync, CI fixes and conflict repair (\`server/github.ts\`, \`server/auto-pull-request.ts\`), and closing and reopening cards. Starting the runs those need belongs to runs.

## Invariants

What this domain refuses. Each id is written in full as `delivery/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | Only a person merges. Unattended review never merges into local main, and on a pull-request board the merge happens on GitHub behind its checks. | [auto-review.ts:239](https://github.com/aglowinthefield/topiary/blob/main/server/auto-review.ts#L239), [integration.ts:972](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L972), [CHANGELOG.md:34](https://github.com/aglowinthefield/topiary/blob/main/CHANGELOG.md#L34) |
| I2 | Approve, request changes and review comments act only on the snapshot that was reviewed. If the worktree or main changed since, Topiary refuses and asks for a fresh diff, so nothing unreviewed is merged or sent back. | [integration.ts:678](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L678), [integration.ts:988](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L988), [index.ts:791](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L791), [index.ts:801](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L801) |
| I3 | Topiary never deletes unmerged work. Closing a card keeps its runs, worktree and branch, so Reopen brings it back; Topiary removes a card's worktree and branch only after its merge commit is on origin/main. | [board.ts:1403](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1403), [github.ts:497](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L497), [github.ts:505](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L505) |
| I4 | Courtesies never block core work. A pull request comment or reaction that fails is logged and a failed telemetry call is dropped, and the merge or push carries on. Core work (a merge or push) fails loudly instead. | [github.ts:305](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L305), [github.ts:318](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L318), [integration.ts:955](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L955) |

## Proposed invariants

- One card has at most one open pull request. A squash merge on GitHub once led to a duplicate (card bf84a44b); promote once sync refuses to open a second.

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
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/auto-review.test.ts tests/github-pr.test.ts tests/integration.test.ts`.
