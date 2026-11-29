# Topiary agent notes

- Treat `DESIGN.md` as the source of truth for visual decisions, and load the `house-style` skill for UI work. Keep `DESIGN.md` in step with `src/style.css` and run `npm run design:lint` after changing either.

## Invariants

- `docs/personas/topiary.md` lists the rules Topiary refuses to break, with sources. Cite them by id (`topiary/I3`). A change that relies on a new rule proposes it under Proposed invariants there.

## Philosophy

Design decisions here follow [Tom's philosophy](https://github.com/aglowinthefield/skills/blob/main/philosophy/PHILOSOPHY.md), also at `~/code/PHILOSOPHY.md` on mochi. Read it before adding a module, a seam with another project, a loop, a schema change or a test strategy. A `## Departures` section in this file lists where this repo breaks it on purpose.
