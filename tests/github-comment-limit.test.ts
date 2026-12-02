import { test } from "node:test";
import assert from "node:assert/strict";
import { commentBody } from "../server/github.js";

test("a comment past GitHub's 65,536-character limit is cut to fit and says so", () => {
  assert.equal(commentBody("short"), "short");
  const cut = commentBody("x".repeat(100_000));
  assert.equal(cut.length, 65_536);
  assert.match(cut, /cut to fit GitHub's comment limit; the full text is on the Topiary card\)$/);
});
