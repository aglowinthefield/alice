import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Integration } from "../server/integration.js";
import { fixture, reviewedCard } from "./github-pr-fixture.js";

test("a diff too big for the viewer says so, whether or not Git's output fits the buffer", async () => {
  const f = fixture(undefined, "default");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    for (const megabytes of [3, 9]) {
      writeFileSync(join(worktree, "big.txt"), "line of generated text\n".repeat(megabytes * 1024 * 1024 / 23));
      assert.throws(() => new Integration(f.board, f.data).review(card), (error: Error) => {
        assert.equal(error.message, "Review diff exceeds 2 MB; inspect the worktree outside Topiary", `${megabytes} MB`);
        return true;
      });
    }
  } finally { f.cleanup(); }
});
