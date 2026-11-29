---
domain: runs
owner: Tom
status: draft
---

## Scope

Starting, running and stopping agent work: card and run states and `claim` in `server/board.ts`, `server/worker.ts`, automatic pickup (`server/auto-pickup.ts`), concurrency, limits and loop guards (`server/repo-limits.ts`), and restart recovery.

## Invariants

What this domain refuses. Each id is written in full as `runs/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | A card has at most one run at a time, and a card in Triage, Done or Archived, waiting on dependencies, or mid-approval never starts one. Every paid run traces back to a decision someone made. | [board.ts:1740](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1740) |
| I2 | Every automated loop is capped, and the caps hold even with a board's limits off: a 60-minute run timeout, 2 reviewer send-backs, 2 hook send-backs, 3 CI fixes, 3 conflict repairs, 3 automatic pushes. | [repo-limits.ts:15](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L15) |
| I3 | A run a person starts is never refused for machine capacity; only automatic work waits for an agent slot. | [repo-limits.ts:78](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L78) |
| I4 | A restart never resumes or retries work on its own. Runs active when the server stopped become Interrupted and wait for a person, and pickup never resumes an interrupted run or restarts a failed one. | [board.ts:457](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L457), [auto-pickup.ts:7](https://github.com/aglowinthefield/topiary/blob/main/server/auto-pickup.ts#L7) |

## Proposed invariants

- Stop and the run timeout end the whole process tree, so no tool keeps running or spending after its run ends. Card 84da10ba is building it; promote once a test enforces it on each platform.

## Standing questions

- Could this start a paid run nobody decided on? (I1)
- If the server restarts or crashes halfway, what does this leave behind, and does startup clean it up without touching live work? (I4)
- Does a new loop have a cap and a visible cost? (I2)

## Cost model

Agent runs cost money; nothing else here does. On the topiary board a card's runs cost a median $1.36 and a 90th percentile $8. A starvation or retry bug multiplies that, so a start path must say who decided it.

## Key files

- `server/board.ts`: card and run states, `claim`, `recoverInterruptedRuns`.
- `server/worker.ts`: starts and ends Pi runs, timeouts, stop.
- `server/auto-pickup.ts`: the pickup tick.
- `server/repo-limits.ts`: concurrency, limits and loop guards.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build` (format, lint, typecheck, Vite).
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/worker.test.ts tests/auto-pickup.test.ts`.
- The live board runs on mochi (`http://mochi:4317`); `topiary pickup` and `topiary agents` show the limits in force.
