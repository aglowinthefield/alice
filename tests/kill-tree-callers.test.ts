import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { writeTopic } from "../server/chat.js";
import { discuss } from "../server/discuss.js";
import { draftPullRequest } from "../server/pr-draft.js";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const realSetTimeout = setTimeout;
const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise(resolve => realSetTimeout(resolve, 100)); };

/**
 * A Pi stand-in that starts a long-lived descendant, records its pid, prints `flood` characters, then hangs.
 * On Windows the descendant is detached, which takes it out of the job libuv gives each child, as a tool started
 * through a shell would be; only Topiary's own job still holds it.
 */
function hangingPi(dir: string, flood: number) {
  const path = join(dir, "pi-hang");
  writeFileSync(path, `#!/usr/bin/env node
const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", detached: process.platform === "win32" });
require("fs").writeFileSync(${JSON.stringify(join(dir, "descendant.pid"))}, String(c.pid));
process.stdout.write("x".repeat(${flood}) + "\\n");
setInterval(() => {}, 1000);
`);
  chmodSync(path, 0o755);
  return { path, descendant: () => Number(readFileSync(join(dir, "descendant.pid"), "utf8")) };
}

/** Stopping Pi must end the descendant too: `child.kill()` alone would leave it running. */
async function checkDescendant(pi: ReturnType<typeof hangingPi>) {
  const pid = pi.descendant();
  try {
    await until(() => !alive(pid));
    assert.equal(alive(pid), false, "descendant is gone");
  } finally { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
}
const descendantRecorded = (dir: string) => existsSync(join(dir, "descendant.pid")) && readFileSync(join(dir, "descendant.pid"), "utf8") !== "";

/** A committed repository, a board with one Ready card in it, and a worker whose Pi is `hangingPi`. */
function cardRun(dir: string) {
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const pi = hangingPi(dir, 0);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), pi.path);
  const card = board.createCard({ title: "Hang", body: "", repo });
  board.setStatus(card.id, "ready");
  return { pi, board, worker, card: board.getCard(card.id)! };
}

const withDir = async (fn: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-kill-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("a chat topic that exceeds its output limit stops Pi and what Pi started", () => withDir(async dir => {
  const pi = hangingPi(dir, 250_000);
  await assert.rejects(writeTopic(pi.path, dir, [], "hello"), /Pi failed|topic/);
  await checkDescendant(pi);
}));

test("a pull request draft that exceeds its output limit stops Pi and what Pi started", () => withDir(async dir => {
  mkdirSync(join(dir, ".github"), { recursive: true });
  writeFileSync(join(dir, ".github", "pull_request_template.md"), "## Summary\n");
  const pi = hangingPi(dir, 1_100_000);
  const draft = await draftPullRequest({ card: { id: "c", title: "t", body: "" } as never, run: { output: "" } as never, worktree: dir, patch: "", piBin: pi.path, models: [] });
  assert.match(draft.problem, /output limit/);
  await checkDescendant(pi);
}));

test("a discussion that runs past ten minutes stops Pi and what Pi started", () => withDir(async dir => {
  const pi = hangingPi(dir, 10);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const result = discuss({ prompt: "hi", cwd: dir, piBin: pi.path, models: [] });
    const settled = result.then(() => undefined, error => error as Error);
    // The fake records its descendant before the timer fires; real time passes while waiting for the file.
    await until(() => existsSync(join(dir, "descendant.pid")) && readFileSync(join(dir, "descendant.pid"), "utf8") !== "");
    mock.timers.tick(10 * 60_000);
    assert.match((await settled)!.message, /timed out or exceeded/);
  } finally { mock.timers.reset(); }
  await checkDescendant(pi);
}));

test("Stop ends a card run's whole process tree", () => withDir(async dir => {
  const { pi, board, worker, card } = cardRun(dir);
  try {
    const run = worker.start(card);
    await until(() => descendantRecorded(dir));
    worker.stop(run.id);
    await until(() => board.getRun(run.id)?.status === "failed");
    assert.match(board.getRun(run.id)?.error ?? "", /Topiary sent SIGTERM: manual stop/);
    await checkDescendant(pi);
  } finally { board.close(); }
}));

test("the run timeout ends a card run's whole process tree", () => withDir(async dir => {
  const { pi, board, worker, card } = cardRun(dir);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const run = worker.start(card);
    await until(() => descendantRecorded(dir));
    mock.timers.tick(worker.timing.runTimeoutMs);
    await until(() => board.getRun(run.id)?.status === "failed");
    assert.match(board.getRun(run.id)?.error ?? "", /Topiary sent SIGTERM: \d+-minute run timeout/);
  } finally { mock.timers.reset(); board.close(); }
  await checkDescendant(pi);
}));
