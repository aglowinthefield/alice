---
domain: topiary
owner: Tom
status: draft
---

## Scope

The whole server and CLI: cards and runs (`server/board.ts`, `server/worker.ts`), automatic pickup and limits (`server/auto-pickup.ts`, `server/repo-limits.ts`), agent review (`server/auto-review.ts`), merging and pull requests (`server/integration.ts`, `server/github.ts`) and the HTTP API (`server/index.ts`). The web app, desktop and iOS clients are in scope where they start runs, approve or merge.

## Invariants

What Topiary refuses. Each id is written in full as `topiary/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

The agent reviewer sends a card back only for a failing check, an acceptance criterion the card states and the work misses, or a broken invariant below, cited by id. Any other finding is a follow-up, not a reason to send the work back.

| Id | Rule | Sources |
|---|---|---|
| I1 | Only a person merges. Unattended review never merges into local main, and on a pull-request board the merge happens on GitHub behind its checks. | [auto-review.ts:225](https://github.com/aglowinthefield/topiary/blob/main/server/auto-review.ts#L225), [integration.ts:972](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L972), [CHANGELOG.md:33](https://github.com/aglowinthefield/topiary/blob/main/CHANGELOG.md#L33) |
| I2 | Approve, request changes and review comments act only on the snapshot that was reviewed. If the work changed since, Topiary refuses and asks for a fresh diff, so nothing unreviewed is merged or sent back. | [index.ts:791](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L791), [index.ts:801](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L801), [index.ts:844](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L844) |
| I3 | A card has at most one run at a time, and a card in Triage, Done or Archived, waiting on dependencies, or mid-approval never starts one. Every paid run traces back to a decision someone made. | [board.ts:1740](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1740) |
| I4 | Every automated loop is capped, and the caps hold even with a board's limits off: 2 reviewer send-backs, 2 hook send-backs, 3 CI fixes, 3 conflict repairs, 3 automatic pushes. A runaway loop is a failure. | [repo-limits.ts:15](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L15) |
| I5 | A run a person starts is never refused for machine capacity; only automatic work waits for an agent slot. | [repo-limits.ts:78](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L78) |
| I6 | Closing a card never destroys work. Its runs, worktree and branch stay, so Reopen brings it back. Anything that deletes committed work or a branch needs an explicit confirmation from a person. | [board.ts:1403](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1403) |
| I7 | Courtesies never block core work. A pull request comment, reaction, notification or telemetry call that fails is logged, and the run, merge or push carries on. Core work (a run, merge, migration or push) fails loudly instead. | [github.ts:305](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L305), [github.ts:318](https://github.com/aglowinthefield/topiary/blob/main/server/github.ts#L318), [integration.ts:955](https://github.com/aglowinthefield/topiary/blob/main/server/integration.ts#L955) |
| I8 | The server listens on loopback unless `TOPIARY_HOST` says otherwise. Exposure beyond this machine is opted into, never the default. | [index.ts:64](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L64) |

## Proposed invariants

- Secrets never reach logs, transcripts or pull request bodies. Card b1082f8b is building the redaction; promote this once it lands and a test enforces it.
- Creating a card is idempotent per submission: a retried create with the same key returns the first card, so a lost reply never makes a second paid run. PR #102 built it for the web and iOS create; confirm the CLI and chat paths before promoting.

## Standing questions

- Could this start a paid run nobody decided on? (I3)
- Could this lose work a person hasn't merged? (I1, I6)
- If the server restarts or crashes halfway, what does this leave behind, and does startup clean it up without touching live work?
- Does a new loop have a cap and a visible cost? (I4)

## Cost model

Agent runs and reviews cost money; nothing else does. On this board a card's runs cost a median $1.36 and a 90th percentile $8. Conflict repairs were a quarter of spend in late November 2026 (60 runs, $75 in 14 days), and each reviewer send-back is a full extra attempt plus another review, so a finding that isn't worth an attempt belongs in follow-ups.

## Key files

- `server/board.ts`: the database, card and run states, `claim`.
- `server/worker.ts`: starts and ends Pi runs, timeouts, stop.
- `server/auto-review.ts`: the agent reviewer, its prompt and verdict.
- `server/integration.ts`: approve, merge, bring a branch up to date with main.
- `server/github.ts`: pull request sync, CI fixes, conflict repair, comments.
- `server/repo-limits.ts`: concurrency, limits and loop guards.

## Recent decisions

- [PHILOSOPHY.md](https://github.com/aglowinthefield/skills/blob/main/philosophy/PHILOSOPHY.md): review checks the change against what was asked for; every automated loop has a cap and a visible cost.

## How to run things here

- `npm ci`, then `npm test` for the suite (Node 24) and `npm run build` for format, lint, typecheck and the Vite build.
- `npm run design:lint` checks DESIGN.md.
- `npm run dev` serves the app with the server on port 4317 and Vite on 15173.
- The live board runs on mochi (`http://mochi:4317`); `topiary` is the CLI.
