import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { renderMetrics, type ActiveWork, type Live } from "../server/metrics.js";
import { parseTime } from "../server/stats.js";
import { Worker } from "../server/worker.js";
import { blockingStats } from "../server/blocking.js";

// topiary_active_run_started_seconds: one series per run, agent review and pull request draft going now, for
// Grafana's Running now table.

/** The value of one sample line, found by its exact name and labels. */
const sample = (text: string, series: string) => {
  const line = text.split("\n").find(item => item.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

const going = (overrides: Partial<ActiveWork>): ActiveWork => ({ kind: "run", repo: "/code/app", cardId: "c1", title: "Ship it", startedAt: Date.parse("2026-01-01T10:00:00Z"), ...overrides });
const live = (overrides: Partial<Live>): Live => ({ runs: 0, reviews: 0, pullRequests: 0, work: [], ...overrides });
/** The Running now series in a scrape: each one's labels as written, and its value. */
const runningNow = (text: string) => text.split("\n").filter(line => line.startsWith("topiary_active_run_started_seconds{"))
  .map(line => { const end = line.lastIndexOf("} "); return { labels: line.slice("topiary_active_run_started_seconds{".length, end), value: Number(line.slice(end + 2)) }; });
/** A repository path as it appears in a label value: backslashes (Windows paths) are escaped. */
const repoLabel = (path: string) => path.replace(/\\/g, "\\\\");

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * A fake Pi written in JavaScript, so it runs on every platform: an npm-style `.cmd` shim on Windows, which Topiary
 * runs under node (server/platform.ts), and a shell wrapper elsewhere. `body` runs with these helpers: `until(file)`
 * waits for a gate file, `emit(...events)` prints Pi's JSON events and `settled` is the event that ends a clean run.
 */
function fakePi(dir: string, name: string, body: string) {
  const script = join(dir, `${name}.mjs`), bin = join(dir, name);
  writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const until = async file => { while (!existsSync(file)) await new Promise(resolve => setTimeout(resolve, 20)); };
const emit = (...events) => { for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n"); };
const settled = { type: "agent_settled", aborted: false };
${body}
`);
  if (process.platform === "win32") writeFileSync(`${bin}.cmd`, `@"%~dp0\\${name}.mjs" %*\r\n`);
  else { writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`); chmodSync(bin, 0o755); }
  return bin;
}
/** Fake Pi code for a card run: a change in the worktree, then a clean finish. */
const workBody = `appendFileSync("feature.txt", "feature\\n"); emit(settled);`;
/** Whether a process is still running. */
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A repository with one commit on main, pushed to a local bare origin. */
function gitRepo(dir: string, files: Record<string, string>) {
  const repo = join(dir, "repo"), origin = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), text); }
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  execFileSync("git", ["-C", repo, "push", "-q", "-u", "origin", "main"]);
  return repo;
}

/** A Topiary data directory in `home` whose board holds one card that has reached Review, run by `pi` in this process. */
async function reviewCard(home: string, repo: string, pi: string, setUp: (board: Board, boardId: string) => void) {
  const data = join(home, "data");
  mkdirSync(data);
  const board = new Board(join(data, "topiary.sqlite"));
  try {
    const repoBoard = board.addRepo(repo);
    setUp(board, repoBoard.id);
    const card = board.createCard({ title: "Add the feature file", body: "", repo });
    board.setStatus(card.id, "ready");
    const worker = new Worker(board, data, pi);
    const run = worker.start(board.getCard(card.id)!);
    // A card run's shim outlives a drain, so this waits for the run itself.
    await waitFor(() => worker.activeCount === 0);
    assert.equal(board.getRun(run.id)?.status, "review", board.getRun(run.id)?.error ?? "");
    return { boardId: repoBoard.id, cardId: card.id };
  } finally { board.close(); }
}

test("a title is cut to 80 code points, keeping an emoji at the limit whole", () => {
  const title = `${"a".repeat(79)}🐈 and the rest is left out`;
  const text = renderMetrics({ runs: [], reviews: [], cards: [], closes: [] }, live({ work: [going({ title })] }), "1", blockingStats());
  assert.deepEqual(runningNow(text), [{ labels: `repo="/code/app",card="c1",title="${"a".repeat(79)}🐈",kind="run"`, value: 1_767_261_600 }]);
});

test("a run going now has one Running now series, gone once the run finishes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-metrics-run-"));
  const gate = join(dir, "gate");
  const repo = gitRepo(dir, { "README.md": "fixture\n" });
  // Pi stays running until the test opens the gate, then settles cleanly.
  const pi = fakePi(dir, "pi-fake", `await until(${JSON.stringify(gate)}); emit({ type: "turn_start" }, { type: "turn_end", message: { stopReason: "stop" } }, settled);`);
  const board = new Board(join(dir, "board.sqlite")), worker = new Worker(board, join(dir, "data"), pi);
  try {
    const title = "Show what Topiary is running in Grafana's Running now table, one row per run, review and draft";
    const card = board.createCard({ title, body: "", repo });
    board.setStatus(card.id, "ready");
    const run = worker.start(board.getCard(card.id)!);
    const series = () => runningNow(renderMetrics(board.statsInput(), live({ runs: worker.activeCount, work: board.runsGoingNow(worker.activeRunIds) }), "1", blockingStats()));

    assert.deepEqual(series(), [{ labels: `repo="${repoLabel(repo)}",card="${card.id}",title="${title.slice(0, 80)}",kind="run"`, value: parseTime(run.startedAt)! / 1000 }]);
    writeFileSync(gate, "");
    await waitFor(() => worker.activeCount === 0);
    assert.equal(board.getRun(run.id)?.status, "review", board.getRun(run.id)?.error ?? "");
    assert.deepEqual(series(), []);
  } finally {
    // Let Pi exit before its directory goes, even when an assertion failed.
    writeFileSync(gate, "");
    await worker.shutdown();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function freePort() {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return port;
}

/** Starts Topiary's server on a free port with its data in `home`, and resolves once it answers. */
async function startServer(home: string, env: Record<string, string>) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), ...env },
  });
  const url = (path: string) => `http://127.0.0.1:${port}${path}`;
  const deadline = Date.now() + 8000;
  while (true) {
    try { await fetch(url("/api/boards")); break; }
    catch { if (Date.now() > deadline || child.exitCode !== null) throw new Error("server did not start"); await new Promise(r => setTimeout(r, 25)); }
  }
  const stop = () => new Promise<void>(resolve => { if (child.exitCode !== null) return resolve(); child.once("close", () => resolve()); child.kill("SIGTERM"); });
  return { url, stop, metrics: async () => (await fetch(url("/metrics"))).text() };
}

type Drafting = { server: Awaited<ReturnType<typeof startServer>>; boardId: string; cardId: string; labels: string; startedAfter: number; pids: () => number[]; stops: () => number[]; release: () => void };
/**
 * Runs `body` against a server whose manual-approval github-pr board has a card in Review, which the server starts
 * drafting at startup. The drafter (the only Pi call without tools) records its pid and holds the draft open until the
 * test ends; with `slowStop` it answers SIGTERM by recording its pid again and exiting only once `release()` is called.
 */
async function withDrafting(name: string, slowStop: boolean, body: (drafting: Drafting) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), `topiary-metrics-${name}-`));
  const gate = join(home, "gate"), releaseFile = join(home, "release"), drafters = join(home, "drafters"), stopped = join(home, "stopped");
  // A PR template makes Topiary ask Pi for the draft instead of using the card text.
  const repo = gitRepo(home, { "README.md": "fixture\n", ".github/pull_request_template.md": "Summary\n" });
  const reply = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ title: "Add the feature file", body: "Summary\n\nAdds feature.txt." }) }] } };
  // The SIGTERM handler is in place before the pid is recorded, so a recorded drafter always shows it.
  const onStop = slowStop ? `process.on("SIGTERM", async () => { appendFileSync(${JSON.stringify(stopped)}, process.pid + "\\n"); await until(${JSON.stringify(releaseFile)}); process.exit(0); });` : "";
  const pi = fakePi(home, "pi-fake", `if (process.argv.includes("--no-tools")) { ${onStop} appendFileSync(${JSON.stringify(drafters)}, process.pid + "\\n"); await until(${JSON.stringify(gate)}); emit(${JSON.stringify(reply)}, settled); } else { ${workBody} }`);
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map(Number);
  let server: Drafting["server"] | undefined;
  try {
    const { boardId, cardId } = await reviewCard(home, repo, pi, (board, id) => {
      // Manual approval: new boards start with auto-review on.
      board.setAutoReview(id, false); board.setRemoteUrl(id, "https://github.com/acme/widgets"); board.setIntegration(id, "github-pr");
    });
    const startedAfter = Date.now() / 1000;
    // A slow-stopping drafter must outlast the SIGKILL that follows SIGTERM, however slow the machine.
    server = await startServer(home, { TOPIARY_METRICS: "1", TOPIARY_PI_BIN: pi, ...(slowStop && { TOPIARY_KILL_AFTER_MS: "60000" }) });
    await body({ server, boardId, cardId, startedAfter, labels: `repo="${repoLabel(repo)}",card="${cardId}",title="Add the feature file",kind="pr_draft"`,
      pids: () => lines(drafters), stops: () => lines(stopped), release: () => writeFileSync(releaseFile, "") });
  } finally {
    // Let every drafter exit before the server stops, so nothing still runs in the directory being removed.
    writeFileSync(releaseFile, "");
    writeFileSync(gate, "");
    await server?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}
/** Starts the card's next attempt; it finishes at once and reaches Review. */
async function startAttempt({ server, boardId, cardId }: Drafting) {
  assert.equal((await fetch(server.url(`/api/boards/${boardId}/cards/${cardId}/start`), { method: "POST" })).status, 202);
}

test("/metrics lists one pull request draft per card: a newer attempt reaching Review replaces the draft still being written", () => withDrafting("draft", false, async drafting => {
  const { server, labels, startedAfter, pids } = drafting;
  const series = async () => runningNow(await server.metrics());
  // The first draft is listed from the moment its drafter runs.
  await waitFor(() => pids().length === 1);
  const [first, ...others] = await series();
  assert.deepEqual(others, []);
  assert.equal(first.labels, labels);
  assert.ok(first.value >= startedAfter && first.value <= Date.now() / 1000, `start time ${first.value} is not during this test`);

  // A second attempt reaches Review while the first draft is still open; the first drafter is stopped and the new one starts.
  await startAttempt(drafting);
  await waitFor(() => pids().length === 2);
  await waitFor(() => !alive(pids()[0]));
  const text = await server.metrics();
  assert.deepEqual(runningNow(text).map(item => item.labels), [labels]);
  assert.ok(runningNow(text)[0].value >= first.value);
  // The count of automatic pull requests is unchanged: this draft is for a person's Approve.
  assert.equal(sample(text, "topiary_active_pull_request_drafts"), 0);
}));

test("a replaced draft stays listed until its drafter exits, and the next draft waits for it", { skip: process.platform === "win32" && "taskkill ends Pi at once, so it cannot delay its exit" }, () => withDrafting("slow-stop", true, async drafting => {
  const { server, boardId, cardId, labels, pids, stops, release } = drafting;
  const series = async () => runningNow(await server.metrics());
  await waitFor(() => pids().length === 1);
  const [first] = await series();

  // The second attempt stops the first drafter, which does not exit yet, and reaches Review, where its draft is prepared.
  await startAttempt(drafting);
  await waitFor(() => stops().includes(pids()[0]));
  await waitFor(async () => (await (await fetch(server.url(`/api/boards/${boardId}/cards/${cardId}/pr-draft`))).json()).hooks !== null);
  assert.deepEqual(await series(), [first]);
  assert.deepEqual(pids(), [pids()[0]]);
  assert.ok(alive(pids()[0]));

  // Once the first drafter exits, the replacement starts and is the only draft listed.
  release();
  await waitFor(() => pids().length === 2);
  await waitFor(() => !alive(pids()[0]));
  await waitFor(async () => (await series()).length === 1 && (await series())[0].value !== first.value);
  assert.deepEqual((await series()).map(item => item.labels), [labels]);
}));

test("/metrics lists an agent review while it runs, and drops it once the review settles", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-metrics-review-"));
  const gate = join(home, "gate");
  const repo = gitRepo(home, { "README.md": "fixture\n" });
  // The reviewer (a --print call) waits for the gate and gives no verdict, so the review settles as needing a person.
  const pi = fakePi(home, "pi-fake", `if (process.argv.includes("--print")) { await until(${JSON.stringify(gate)}); emit(settled); } else { ${workBody} }`);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const { cardId } = await reviewCard(home, repo, pi, (board, id) => board.setAutoReview(id, true));
    const startedAfter = Date.now() / 1000;
    server = await startServer(home, { TOPIARY_METRICS: "1", TOPIARY_PI_BIN: pi });
    const series = async () => runningNow(await server!.metrics());
    await waitFor(async () => (await series()).length > 0);
    const text = await server.metrics();
    assert.deepEqual(runningNow(text).map(item => item.labels), [`repo="${repoLabel(repo)}",card="${cardId}",title="Add the feature file",kind="agent_review"`]);
    const [review] = runningNow(text);
    assert.ok(review.value >= startedAfter && review.value <= Date.now() / 1000, `start time ${review.value} is not during this test`);
    assert.equal(sample(text, "topiary_active_agent_reviews"), 1);

    writeFileSync(gate, "");
    await waitFor(async () => (await series()).length === 0);
    assert.equal(sample(await server.metrics(), "topiary_active_agent_reviews"), 0);
  } finally {
    writeFileSync(gate, "");
    await server?.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
