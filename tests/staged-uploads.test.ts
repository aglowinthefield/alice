import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createWithUploads, StagedUploads, type StagedUpload } from "../server/staged-uploads.js";
import { Board } from "../server/board.js";
import { attachmentPath } from "../server/attachments.js";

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

test("a file that can't be moved makes no card, and a cleanup error after the card is made leaves its files on it", () => {
  const { dir, staged, upload, cleanup } = setup();
  const target = (item: StagedUpload) => join(dir, "card", item.id, item.name);
  try {
    const kept = upload("kept", "kept"), lost = upload("lost", "lost");
    rmSync(lost);
    let made = false;
    const create = () => staged.attach(move => { for (const item of staged.take(["kept", "lost"], "/repo")) move(item, target(item)); made = true; return "card"; });
    assert.throws(create, /ENOENT/);
    assert.equal(made, false, "the card's transaction never reached its commit");
    assert.equal(readFileSync(kept, "utf8"), "kept", "the file that did move went back");

    upload("u1", "one");
    // The holding area can't remove the used upload's folder, as on a read-only or busy disk.
    chmodSync(join(dir, "uploads"), 0o500);
    const card = staged.attach(move => { for (const item of staged.take(["u1"], "/repo")) move(item, target(item)); return "card"; });
    assert.equal(card, "card");
    assert.equal(readFileSync(join(dir, "card", "u1", "u1.txt"), "utf8"), "one", "the card keeps its file");
    assert.throws(() => staged.take(["u1"], "/repo"), /not waiting/, "and the upload is used up");
  } finally { chmodSync(join(dir, "uploads"), 0o700); cleanup(); }
});

test("a read that fails after the files moved makes no card and puts the files back", () => {
  const { dir, staged, upload, cleanup } = setup();
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const waiting = upload("u1", "one");
    const getCard = board.getCard.bind(board);
    // The database fails to read the finished card once its file has left the holding area.
    board.getCard = id => { if (!existsSync(waiting)) throw new Error("disk I/O error"); return getCard(id); };
    const input = { title: "With a file", body: "", repo: "/repo", origin: "ui" as const, idempotencyKey: "ui:read-fails" };
    assert.throws(() => createWithUploads(board, staged, dir, input, staged.take(["u1"], "/repo")), /disk I\/O error/);
    board.getCard = getCard;
    assert.deepEqual(board.listCards("/repo"), [], "no card, so none can start without its file");
    assert.equal(readFileSync(waiting, "utf8"), "one", "the file waits for another try");

    const card = createWithUploads(board, staged, dir, input, staged.take(["u1"], "/repo"));
    assert.equal(card.status, "ready");
    const [file] = board.listAttachments(card.id);
    assert.equal(readFileSync(attachmentPath(dir, file), "utf8"), "one", "the retry makes the Ready card with its file");
  } finally { board.close(); cleanup(); }
});
