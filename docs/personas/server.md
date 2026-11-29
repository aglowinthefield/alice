---
domain: server
owner: Tom
status: draft
---

## Scope

The HTTP server and its edges: binding, host and origin checks, and the API surface (`server/index.ts`), the CLI's connection to it (`scripts/topiary.mjs`), and the database schema and its migrations.

## Invariants

What this domain refuses. Each id is written in full as `server/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | The server listens on loopback unless `TOPIARY_HOST` says otherwise. Exposure beyond this machine is opted into, never the default. | [index.ts:64](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L64) |
| I2 | A request whose Host is not loopback or an allowed host gets 403, and so does a cross-origin request from an origin not allowed, so a web page can't drive the API through DNS rebinding. Extra hosts are listed in `TOPIARY_ALLOWED_HOSTS`. | [index.ts:201](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L201), [index.ts:300](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L300) |
| I3 | The CLI refuses a server that isn't on loopback unless `TOPIARY_ALLOW_REMOTE=1`, so a mistyped URL never sends commands to another machine. | [topiary.mjs:46](https://github.com/aglowinthefield/topiary/blob/main/scripts/topiary.mjs#L46) |

## Proposed invariants

- Binding beyond loopback requires a token (card 9fa8c13b).
- Secrets never reach logs, transcripts or pull request bodies (card b1082f8b).
- Each schema migration runs once, in its own transaction, and a failed one stops startup (card ae5e6723, PR #116).

## Standing questions

- Does this widen who can reach the API, or what a request from another origin can do? (I1, I2)
- Does this write anything secret where a log, transcript or pull request can show it?
- Can an old database still start, and does a new one refuse to start on older code?

## Cost model

Nothing here costs money directly; a hole here lets someone else start paid runs.

## Key files

- `server/index.ts`: binding, host and origin checks, routes.
- `scripts/topiary.mjs`: the CLI and its server URL check.
- `server/board.ts`: the schema.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build`.
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/api.test.ts`.
