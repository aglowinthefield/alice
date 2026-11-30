import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StagedUploads, type StagedUpload } from "../server/staged-uploads.js";

/** A holding area with a clock the test moves, and an upload helper that writes the bytes the route would stream. */
function setup(ttlMs = 1000) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-staged-")), clock = { now: 0 };
  const staged = new StagedUploads(join(dir, "uploads"), ttlMs, () => clock.now);
  const upload = (id: string, text: string, repo = "/repo") => {
    const path = staged.path(id, `${id}.txt`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    staged.add({ id, repo, name: `${id}.txt`, type: "text/plain", size: text.length });
    return path;
  };
  return { dir, clock, staged, upload, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("an unclaimed upload expires on the timer's call, with no other upload needed, and can't be claimed after", () => {
  const { clock, staged, upload, cleanup } = setup();
  try {
    const kept = upload("kept", "a"), late = upload("late", "b");
    clock.now = 1000;
    assert.equal(staged.expire(), 0, "nothing is older than the expiry yet");
    clock.now = 1001;
    assert.equal(staged.expire(), 2);
    assert.equal(existsSync(kept) || existsSync(late), false, "their files are gone");
    // A claim checks the expiry itself, without waiting for the timer.
    upload("claimed-late", "c");
    clock.now = 2002;
    assert.throws(() => staged.take(["claimed-late"], "/repo"), /not waiting on this board/);
  } finally { cleanup(); }
});

test("a create names each upload once, on its own board", () => {
  const { staged, upload, cleanup } = setup();
  try {
    upload("u1", "a");
    assert.throws(() => staged.take(["u1", "u1"], "/repo"), /more than once/);
    assert.throws(() => staged.take(["u1"], "/other"), /not waiting on this board/);
    assert.deepEqual(staged.take(["u1"], "/repo").map(item => item.id), ["u1"], "a refused create leaves the upload for a corrected one");
  } finally { cleanup(); }
});

test("a create that fails after moving files puts them back, so the same draft can try again", () => {
  const { dir, staged, upload, cleanup } = setup();
  try {
    const first = upload("u1", "one"), second = upload("u2", "two");
    const target = (item: StagedUpload) => join(dir, "card", item.id, item.name);
    const uploads = staged.take(["u1", "u2"], "/repo");
    assert.throws(() => staged.attach(move => { move(uploads[0], target(uploads[0])); move(uploads[1], target(uploads[1])); throw new Error("commit failed"); }), /commit failed/);
    assert.deepEqual([readFileSync(first, "utf8"), readFileSync(second, "utf8")], ["one", "two"], "both files are back where they waited");

    const card = staged.attach(move => { for (const item of staged.take(["u1", "u2"], "/repo")) move(item, target(item)); return "card"; });
    assert.equal(card, "card");
    assert.equal(readFileSync(target(uploads[1]), "utf8"), "two");
    assert.equal(existsSync(dirname(first)), false, "a used upload's folder is removed");
    assert.throws(() => staged.take(["u1"], "/repo"), /not waiting/, "an upload is claimed once");
  } finally { cleanup(); }
});
