# Topiary agent notes

- Treat `DESIGN.md` as the source of truth for visual decisions, and load the `house-style` skill for UI work. Keep `DESIGN.md` in step with `src/style.css` and run `npm run design:lint` after changing either.
- Cards you file on the Topiary board after discussing a Topiary change with Tom go straight to Ready (`topiary create`, then `topiary ready <id> --yes`), not Triage.
- Put a new feature's tests in a new file named for the feature (for example `tests/today-capture.test.ts`), so parallel cards don't all append to the same shared file and conflict. Add to an existing file only when the test covers behaviour that file already tests.

## Invariants

- `docs/personas/` holds one persona per domain (runs, delivery, server): its scope and the rules it refuses to break, with sources. Cite them by id (`runs/I1`). A change that relies on a new rule proposes it under Proposed invariants in its domain's persona.

## Philosophy

Design decisions here follow [Tom's philosophy](https://github.com/aglowinthefield/skills/blob/main/philosophy/PHILOSOPHY.md), also at `~/code/PHILOSOPHY.md` where that checkout exists. Read it before adding a module, a seam with another project, a loop, a schema change or a test strategy. A `## Departures` section in this file lists where this repo breaks it on purpose.
