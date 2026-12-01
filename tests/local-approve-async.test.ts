import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";

// Each test fails, rather than hangs, if a gate never opens.
const deadline = { timeout: 60_000 };

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}
/** Git with the repository's hooks off, for the test's own changes while a hook is held. */
const quietGit = (dir: string, repo: string, ...args: string[]) => git(repo, "-c", `core.hooksPath=${join(dir, "no-hooks")}`, ...args);

/**
 * A program a hook, filter or upload-pack runs that holds until the test releases it. It connects to the test's
 * server, so the test learns it started from the connection, not by polling. It exits 0 only when released: if the
 * test ends first, `close()` drops the connection and it exits 1, failing the Git command that ran it. As a clean
 * filter (`filter` mode) it then copies its input to its output.
 */
async function gate(dir: string) {
  const sockets = new Set<Socket>();
  const waiting: { count: number; resolve: () => void }[] = [];
  let arrivals = 0, open = 0, overlapped = false, released = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); open--; });
    if (open++ > 0) overlapped = true;
    arrivals++;
    if (released) socket.end("go");
    for (const wait of waiting.filter(item => arrivals >= item.count)) wait.resolve();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const script = join(dir, "gate.mjs");
  writeFileSync(script, `import { connect } from "node:net";
let released = false;
const socket = connect(${(server.address() as AddressInfo).port}, "127.0.0.1");
socket.on("data", data => { released ||= String(data).includes("go"); });
socket.on("error", () => process.exit(1));
socket.on("close", () => {
  if (!released) process.exit(1);
  if (process.argv[2] === "filter") process.stdin.pipe(process.stdout); else process.exit(0);
});
`);
  const command = `"${process.execPath}" "${script}"`;
  return {
    command,
    /** Writes `repo`'s `name` hook so it holds at this gate. */
    hook(repo: string, name: string) {
      const path = join(repo, ".git", "hooks", name);
      writeFileSync(path, `#!/bin/sh\nexec ${command}\n`);
      chmodSync(path, 0o755);
    },
    /** Resolves once `count` programs have reached the gate. */
    arrived: (count = 1) => new Promise<void>(resolve => { if (arrivals >= count) resolve(); else waiting.push({ count, resolve }); }),
    get arrivals() { return arrivals; },
    /** Whether a program reached the gate while another still held there. */
    get overlapped() { return overlapped; },
    /** Lets every held program go on, and every later one pass straight through. */
    release() { released = true; for (const socket of sockets) socket.end("go"); },
    close() { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}

function repoWithMain(dir: string) {
  const repo = join(dir, "repo");
  mkdirSync(repo); mkdirSync(join(dir, "no-hooks"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  return repo;
}
/** A card in Review whose run wrote `file`, uncommitted, in its own worktree, as a finished run leaves it. */
function reviewCard(board: Board, repo: string, data: string, title: string, file: string) {
  const card = board.createCard({ title, body: "", repo });
  board.setStatus(card.id, "ready");
  const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  board.attach(run.id, process.pid, worktree);
  board.finish(run.id, "review");
  writeFileSync(join(worktree, file), `${title}\n`);
  return board.getCard(card.id)!;
}

/** A server on `data`, once it listens. Its port comes from its log line, so no fixed port and no polling. */
async function serve(home: string, data: string) {
  // No agent runs in these tests; a stand-in Pi fails at once if anything tries.
  const pi = join(home, "no-pi");
  writeFileSync(pi, "#!/bin/sh\nexit 1\n");
  chmodSync(pi, 0o755);
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: data, TOPIARY_PORT: "0", TOPIARY_PI_BIN: pi, TOPIARY_WT_BIN: join(home, "no-wt") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const port = await new Promise<string>((resolve, reject) => {
    let log = "";
    child.stdout.on("data", chunk => { log += chunk.toString(); const found = log.match(/Topiary listening on http:\/\/[^:]+:(\d+)/); if (found) resolve(found[1]); });
    child.once("exit", () => reject(new Error(`Server exited before it listened: ${output}`)));
  });
  const url = `http://127.0.0.1:${port}/api`;
  return {
    url,
    output: () => output,
    request: async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    },
    stop: async () => { if (child.exitCode === null) { child.kill("SIGTERM"); await new Promise(resolve => child.once("close", resolve)); } },
  };
}
/** A Review card served over HTTP, for Approve. */
async function servedCard(file: string) {
  const home = mkdtempSync(join(tmpdir(), "topiary-approve-async-")), data = join(home, "data");
  const repo = repoWithMain(home);
  mkdirSync(join(data, "worktrees"), { recursive: true });
  const board = new Board(join(data, "topiary.sqlite"));
  const repoBoard = board.addRepo(repo);
  // Only Approve touches the card: no agent review starts on it.
  board.setAutoReview(repoBoard.id, false);
  const card = reviewCard(board, repo, data, "Slow Git", file);
  board.close();
  const server = await serve(home, data);
  const base = `/boards/${repoBoard.id}/cards/${card.id}`;
  return { home, repo, base, server, close: async () => { await server.stop(); rmSync(home, { recursive: true, force: true }); } };
}

test("while Approve waits on a commit hook, the server answers, and refuses a run or a draft comment on that card", deadline, async () => {
  const f = await servedCard("work.txt");
  const held = await gate(f.home);
  try {
    const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
    held.hook(f.repo, "pre-commit");
    const approved = f.server.request(`${f.base}/approve`, "POST", { fingerprint });
    await held.arrived();
    const status = await fetch(`${f.server.url}/status`, { signal: AbortSignal.timeout(1000) });
    assert.equal(status.status, 200, "the server answers while the hook runs");
    // Approve holds the card before its first Git call: nothing may start or change its review meanwhile.
    const start = await f.server.request(`${f.base}/start`, "POST");
    assert.ok(start.status >= 400, JSON.stringify(start));
    assert.match(start.data.error, /Approval is in progress/);
    const comment = await f.server.request(`${f.base}/comments`, "POST", { fingerprint, path: "", line: 0, body: "wait" });
    assert.ok(comment.status >= 400, JSON.stringify(comment));
    assert.match(comment.data.error, /unapproved review/);
    assert.equal((await f.server.request(`${f.base}/approval`)).data.pending, true);
    held.release();
    const { status: code, data } = await approved;
    assert.equal(code, 200, JSON.stringify(data));
    assert.equal(data.status, "done");
    assert.equal(git(f.repo, "show", "main:work.txt"), "Slow Git");
    assert.equal((await f.server.request(`${f.base}/runs`)).data.length, 1, "no run started");
    assert.deepEqual((await f.server.request(`${f.base}/comments`)).data, [], "no comment was added");
  } finally { held.close(); await f.close(); }
});

test("while Approve waits on a clean filter reading the work, the server still answers", deadline, async () => {
  const f = await servedCard("work.held");
  const held = await gate(f.home);
  try {
    const { fingerprint } = (await f.server.request(`${f.base}/review?fingerprint=1`)).data;
    // From here on, `git add` of the card's work runs a clean filter that holds at the gate.
    const attributes = join(f.home, "attributes");
    writeFileSync(attributes, "*.held filter=hold\n");
    git(f.repo, "config", "core.attributesFile", attributes);
    git(f.repo, "config", "filter.hold.clean", `${held.command} filter`);
    const approved = f.server.request(`${f.base}/approve`, "POST", { fingerprint });
    await held.arrived();
    const status = await fetch(`${f.server.url}/status`, { signal: AbortSignal.timeout(1000) });
    assert.equal(status.status, 200, "the server answers while the clean filter runs");
    held.release();
    const { status: code, data } = await approved;
    assert.equal(code, 200, JSON.stringify(data));
    assert.equal(data.status, "done");
  } finally { held.close(); await f.close(); }
});

function local(title = "Root work") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-approve-root-"));
  const repo = repoWithMain(dir), data = join(dir, "data");
  mkdirSync(join(data, "worktrees"), { recursive: true });
  const board = new Board(join(dir, "board.sqlite"));
  const integration = new Integration(board, data);
  const card = reviewCard(board, repo, data, title, "work.txt");
  const approve = (id = card.id) => { const fresh = board.getCard(id)!; return integration.approve(fresh, integration.review(fresh).fingerprint); };
  return { dir, repo, data, board, integration, card, approve, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("Approve merges nothing when the repository root leaves main during the merge, and merges once main is back", deadline, async () => {
  const f = local();
  const held = await gate(f.dir);
  try {
    const tip = git(f.repo, "rev-parse", "main");
    // The scratch checkout Approve merges in runs post-checkout; the operator switches branches meanwhile.
    held.hook(f.repo, "post-checkout");
    const approved = f.approve();
    await held.arrived();
    quietGit(f.dir, f.repo, "switch", "-q", "-c", "side");
    held.release();
    await assert.rejects(approved, /repository root left main during Approve \(it is on side\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
    assert.equal(git(f.repo, "rev-parse", "side"), tip, "the branch the root switched to is unchanged");
    assert.equal(f.board.getCard(f.card.id)!.status, "review");
    assert.equal(f.board.approvalPending(f.card.id), true, "the approval stays for a retry");

    quietGit(f.dir, f.repo, "switch", "-q", "main");
    assert.equal((await f.approve()).status, "done");
    assert.equal(git(f.repo, "show", "main:work.txt"), "Root work");
    assert.equal(git(f.repo, "rev-parse", "side"), tip);
  } finally { held.close(); f.close(); }
});

test("Approve leaves the repository root alone when it leaves main while origin is fetched", deadline, async () => {
  const f = local();
  const held = await gate(f.dir);
  try {
    const origin = join(f.dir, "origin.git"), other = join(f.dir, "other");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    git(f.repo, "remote", "add", "origin", origin);
    git(f.repo, "push", "-q", "origin", "main");
    git(f.repo, "fetch", "-q", "origin");
    execFileSync("git", ["clone", "-q", origin, other]);
    writeFileSync(join(other, "theirs.txt"), "theirs\n");
    git(other, "add", "theirs.txt");
    git(other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "theirs");
    git(other, "push", "-q", "origin", "main");
    const tip = git(f.repo, "rev-parse", "main");
    // Origin's upload-pack holds the fetch, and the operator switches branches meanwhile.
    const uploadPack = join(f.dir, "upload-pack");
    writeFileSync(uploadPack, `#!/bin/sh\n${held.command} || exit 1\nexec git upload-pack "$@"\n`);
    chmodSync(uploadPack, 0o755);
    git(f.repo, "config", "remote.origin.uploadpack", uploadPack);
    const approved = f.approve();
    await held.arrived();
    quietGit(f.dir, f.repo, "switch", "-q", "-c", "side");
    held.release();
    await assert.rejects(approved, /repository root left main during Approve \(it is on side\)/);
    assert.equal(git(f.repo, "rev-parse", "main"), tip, "main is unchanged");
    assert.equal(git(f.repo, "rev-parse", "side"), tip, "Git did not fast-forward the branch the root switched to");
    assert.equal(f.board.getCard(f.card.id)!.status, "review");
  } finally { held.close(); f.close(); }
});

test("two approves on one repository take turns, and withdraw refuses while one runs", deadline, async () => {
  const f = local("First");
  const held = await gate(f.dir);
  try {
    const second = reviewCard(f.board, f.repo, f.data, "Second", "second.txt");
    held.hook(f.repo, "pre-commit");
    const first = f.approve(), next = f.approve(second.id);
    await held.arrived();
    assert.throws(() => f.integration.withdraw(f.board.getCard(f.card.id)!), /Approve is still merging this card/);
    held.release();
    assert.deepEqual((await Promise.all([first, next])).map(card => card.status), ["done", "done"]);
    assert.equal(held.arrivals, 2, "each approve committed through the hook");
    assert.equal(held.overlapped, false, "the second commit started only after the first approve");
    // Each merge landed on the one before it, so neither was made against a main that moved under it.
    assert.deepEqual(git(f.repo, "log", "--first-parent", "--format=%s", "main").split("\n"), ["Merge card: Second", "Merge card: First", "initial"]);
  } finally { held.close(); f.close(); }
});
