import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";

test("a Failed card with run work refuses Done by status, names Close without merging, and closes that way", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-test-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const card = board.createCard({ title: "Failed", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    board.finish(board.claim(card.id).id, "failed", "the run failed");
    assert.equal(board.getCard(card.id)!.status, "failed");
    assert.throws(() => board.setStatus(card.id, "done"), /Close without merging \(`topiary close CARD_ID`\)/);
    assert.equal(board.closeReview(card.id).status, "done");
    assert.equal(board.setArchived(dir, [card.id], true)[0].status, "archived");
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
