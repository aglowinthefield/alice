---
domain: runs
owner: Tom
status: confirmed
---

## Scope

Starting, running and stopping agent work: \`claim\`, run states and restart recovery in \`server/board.ts\`, \`server/worker.ts\`, automatic pickup (\`server/auto-pickup.ts\`), and concurrency, limits and loop guards (\`server/repo-limits.ts\`). Closing, approving and merging belong to delivery.

## Invariants

What this domain refuses. Each id is written in full as `runs/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | A card has at most one run at a time, and a card in Triage, Done or Archived, waiting on dependencies, or mid-approval never starts one. | [board.ts:1740](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1740) |
| I2 | Every loop that starts paid work is capped, and the caps hold even with a board's limits off: a 60-minute limit on each agent session, 2 reviewer send-backs, 2 hook send-backs, 3 CI fixes, 3 conflict repairs, 3 automatic pushes, and a fixed backoff list for automatic retries. | [repo-limits.ts:15](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L15), [repo-limits.ts:29](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L29) |
| I3 | A run a person starts is never refused for machine capacity; only automatic work waits for an agent slot. | [repo-limits.ts:78](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L78) |
| I4 | Topiary never resumes a run on its own. A run whose Pi a restart cut off becomes Interrupted and waits for a person; a run whose Pi outlived the restart is followed again, not restarted, and a restart never starts paid work; a failed run waits in Failed. The only automatic retry is an automatic run that hit a temporary provider error or rate limit, which goes back to Ready on a capped backoff. What a restart replays was decided before it (starts queued while the server drained), and a review it cut off is retried once, then left for a person. | [board.ts:457](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L457), [board.ts:463](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L463), [board.ts:1849](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1849), [auto-pickup.ts:7](https://github.com/aglowinthefield/topiary/blob/main/server/auto-pickup.ts#L7), [index.ts:939](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L939) |

## Proposed invariants

- A server restart never ends a card run off Windows and never applies a run's events twice: each batch of events is applied in the same transaction that records how far into the run's event log the board got, and a reattaching server replays up to that offset with effects off. `tests/run-reattach.test.ts` enforces it with a restart mid-run and a run that finished while the server was down.

- Stop and the run timeout end the whole process tree, so no tool keeps running or spending after its run ends. Card 84da10ba is building it; promote once a test enforces it on each platform.

## Standing questions

- Could this start a paid run nobody decided on? (I1, I2)
- If the server restarts or crashes halfway, what does this leave behind, and does startup clean it up without touching live work? (I4)
- Does a new loop have a cap and a visible cost? (I2)

## Cost model

Agent runs cost money; nothing else here does. On the topiary board a card's runs cost a median $1.36 and a 90th percentile $8. A starvation or retry bug multiplies that, so a start path must say who decided it.

## Key files

- `server/board.ts`: card and run states, `claim`, `recoverInterruptedRuns`.
- `server/worker.ts`: starts and ends Pi runs, timeouts, stop, and `reattach` after a restart.
- `server/pi-shim.mjs`: owns a run's Pi so it outlives a server restart, and records its events and exit.
- `server/auto-pickup.ts`: the pickup tick.
- `server/repo-limits.ts`: concurrency, limits and loop guards.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build` (format, lint, typecheck, Vite).
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/worker.test.ts tests/auto-pickup.test.ts`.
- The live board runs on mochi (`http://mochi:4317`); `topiary pickup` and `topiary agents` show the limits in force.
