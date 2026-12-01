import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}
/** Polls for an effect of a real child process (a hook, the server), at most 15 seconds. */
async function until(done: () => boolean | Promise<boolean>, what: string) {
  for (const end = Date.now() + 15_000; !await done();) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
/**
 * A pre-commit hook that logs its start, notes when another copy of it is already running, and holds until `release`
 * exists. The 10-second bound only keeps a failed test from hanging; a passing test releases it at once.
 */
function holdingHook(repo: string, dir: string) {
  const log = join(dir, "hook.log"), busy = join(dir, "hook.busy"), release = join(dir, "release");
  const hook = join(repo, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh
echo start >> '${log}'
[ -e '${busy}' ] && echo overlap >> '${log}'
touch '${busy}'
i=0; while [ ! -e '${release}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done
rm -f '${busy}'
echo end >> '${log}'
`);
  chmodSync(hook, 0o755);
  return { log, started: () => existsSync(log), release: () => writeFileSync(release, "") };
}

test("while Approve waits on a commit hook, the server still answers", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-approve-async-"));
  const repo = join(home, "repo"), fakePi = join(home, "fake-pi");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  writeFileSync(fakePi, `#!/bin/sh
echo work > work.txt
echo '${JSON.stringify({ type: "agent_settled", aborted: false })}'
`);
  chmodSync(fakePi, 0o755);
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), TOPIARY_PI_BIN: fakePi, TOPIARY_WT_BIN: join(home, "no-wt") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  try {
    const url = `http://127.0.0.1:${port}/api`;
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    };
    await until(() => fetch(`${url}/status`).then(() => true, () => false), `the server to start: ${output}`);
    const board = (await request("/boards", "POST", { repo })).data;
    const card = (await request(`/boards/${board.id}/cards`, "POST", { title: "Slow hooks", body: "" })).data;
    const base = `/boards/${board.id}/cards/${card.id}`;
    await request(`${base}/status`, "POST", { status: "ready" });
    assert.equal((await request(`${base}/start`, "POST")).status, 202);
    await until(async () => (await request(`${base}/runs`)).data[0]?.status === "review", `the run to reach Review: ${output}`);
    const { fingerprint } = (await request(`${base}/review?fingerprint=1`)).data;

    const hook = holdingHook(repo, home);
    let settled = false;
    const approved = request(`${base}/approve`, "POST", { fingerprint }).finally(() => { settled = true; });
    await until(hook.started, "the commit hook to start");
    const status = await fetch(`${url}/status`, { signal: AbortSignal.timeout(1000) });
    assert.equal(status.status, 200, "the server answers while the hook runs");
    assert.equal(settled, false, "Approve is still waiting on the hook");
    hook.release();
    const { status: code, data } = await approved;
    assert.equal(code, 200, JSON.stringify(data));
    assert.equal(data.status, "done");
    assert.equal(git(repo, "show", "main:work.txt"), "work");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("two approves on one repository take turns, and withdraw refuses while one runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-approve-turns-"));
  const repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite"));
  const integration = new Integration(board, data);
  try {
    const reviewed = ["First", "Second"].map(title => {
      const card = board.createCard({ title, body: "", repo });
      board.setStatus(card.id, "ready");
      const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
      git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
      board.attach(run.id, process.pid, worktree);
      board.finish(run.id, "review");
      writeFileSync(join(worktree, `${title}.txt`), `${title}\n`);
      const fresh = board.getCard(card.id)!;
      return { card: fresh, fingerprint: integration.review(fresh).fingerprint };
    });
    const hook = holdingHook(repo, dir);
    const [first, second] = reviewed.map(({ card, fingerprint }) => integration.approve(card, fingerprint));
    await until(hook.started, "the first commit hook to start");
    assert.throws(() => integration.withdraw(board.getCard(reviewed[0].card.id)!), /Approve is still merging this card/);
    hook.release();
    assert.deepEqual((await Promise.all([first, second])).map(card => card.status), ["done", "done"]);
    assert.deepEqual(readFileSync(hook.log, "utf8").trim().split("\n"), ["start", "end", "start", "end"], "the second commit waited for the first approve");
    // Each merge landed on the one before it, so neither was made against a main that moved under it.
    assert.deepEqual(git(repo, "log", "--first-parent", "--format=%s", "main").split("\n"), ["Merge card: Second", "Merge card: First", "initial"]);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
