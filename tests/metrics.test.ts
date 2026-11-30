import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { blockingStats } from "../server/blocking.js";
import { renderMetrics } from "../server/metrics.js";
import { compareWithOriginMain } from "../server/origin.js";
import type { StatsRun } from "../server/stats.js";

const run = (overrides: Partial<StatsRun>): StatsRun => ({
  repo: "/code/app", id: "r1", cardId: "c1", attempt: 1, status: "review", startedBy: "operator", agent: "anthropic/opus", ciFix: 0,
  startedAt: "2026-01-01 10:00:00", finishedAt: "2026-01-01 10:04:00", cost: 1.5, inputTokens: 100, outputTokens: 20,
  cacheReadTokens: 300, cacheWriteTokens: 5, cacheTasks: 4, cacheHits: 3, cacheSavedMs: 90_000, ...overrides,
});

/** The value of one sample line, found by its exact name and labels. */
const sample = (text: string, series: string) => {
  const line = text.split("\n").find(item => item.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

test("finished runs become counters and a duration histogram; running ones wait until they finish", () => {
  const text = renderMetrics({
    runs: [run({}), run({ cardId: "c2", cost: 0.5, finishedAt: "2026-01-01 10:20:00" }), run({ status: "failed", agent: "", cost: null }), run({ status: "running", finishedAt: null, cost: 9 })],
    reviews: [{ repo: "/code/app", cardId: "c1", state: "merged", agent: "x", startedAt: "2026-01-01 11:00:00", finishedAt: "2026-01-01 11:01:00", cost: 0.25 }, { repo: "/code/app", cardId: "c1", state: "running", agent: "x", startedAt: "2026-01-01 11:00:00", finishedAt: null, cost: 7 }],
    cards: [{ repo: "/code/app", id: "c1", title: "One", status: "ready", createdAt: "", updatedAt: "", attempts: 1, reviewRounds: 2, ciReworks: 1 }, { repo: "/code/app", id: "c2", title: "Two", status: "ready", createdAt: "", updatedAt: "", attempts: 0, reviewRounds: 0, ciReworks: 0 }],
    closes: [],
  }, { runs: 1, reviews: 0, pullRequests: 2, work: [] }, "1.2.3", blockingStats());

  assert.equal(sample(text, 'topiary_info{version="1.2.3"}'), 1);
  assert.equal(sample(text, 'topiary_runs_total{repo="/code/app",agent="anthropic/opus",status="review",started_by="operator"}'), 2);
  assert.equal(sample(text, 'topiary_runs_total{repo="/code/app",agent="unknown",status="failed",started_by="operator"}'), 1);
  assert.equal(text.includes('status="running"'), false);
  assert.equal(sample(text, 'topiary_run_cost_dollars_total{repo="/code/app",agent="anthropic/opus"}'), 2);
  assert.equal(sample(text, 'topiary_run_tokens_total{repo="/code/app",agent="anthropic/opus",type="cache_read"}'), 600);
  assert.equal(sample(text, 'topiary_build_cache_saved_seconds_total{repo="/code/app"}'), 270);
  // 4 and 20 minutes: the 5 minute bucket holds one, the 30 minute bucket both.
  assert.equal(sample(text, 'topiary_run_duration_seconds_bucket{repo="/code/app",agent="anthropic/opus",status="review",le="300"}'), 1);
  assert.equal(sample(text, 'topiary_run_duration_seconds_bucket{repo="/code/app",agent="anthropic/opus",status="review",le="1800"}'), 2);
  assert.equal(sample(text, 'topiary_run_duration_seconds_bucket{repo="/code/app",agent="anthropic/opus",status="review",le="+Inf"}'), 2);
  assert.equal(sample(text, 'topiary_run_duration_seconds_sum{repo="/code/app",agent="anthropic/opus",status="review"}'), 1440);
  assert.equal(sample(text, 'topiary_run_duration_seconds_count{repo="/code/app",agent="anthropic/opus",status="review"}'), 2);
  assert.equal(sample(text, 'topiary_agent_reviews_total{repo="/code/app",state="merged"}'), 1);
  assert.equal(sample(text, 'topiary_agent_review_cost_dollars_total{repo="/code/app"}'), 0.25);
  assert.equal(sample(text, 'topiary_cards{repo="/code/app",status="ready"}'), 2);
  assert.equal(sample(text, 'topiary_card_review_rounds_total{repo="/code/app"}'), 2);
  assert.equal(sample(text, "topiary_active_runs"), 1);
  assert.equal(sample(text, "topiary_active_pull_request_drafts"), 2);
});

test("label values are escaped", () => {
  const text = renderMetrics({ runs: [], reviews: [], cards: [{ repo: 'C:\\code\\"odd"\nrepo', id: "c1", title: "Odd", status: "ready", createdAt: "", updatedAt: "", attempts: 0, reviewRounds: 0, ciReworks: 0 }], closes: [] }, { runs: 0, reviews: 0, pullRequests: 0, work: [] }, "1", blockingStats());
  assert.equal(sample(text, 'topiary_cards{repo="C:\\\\code\\\\\\"odd\\"\\nrepo",status="ready"}'), 1);
});

test("each slow Git call is timed under its own call site and logs a one-line warning", { skip: process.platform === "win32" && "a bare execFileSync(\"git\") cannot run a fake script on Windows" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-blocking-"));
  const previousPath = process.env.PATH, warn = console.warn, warnings: string[] = [];
  writeFileSync(join(dir, "git"), "#!/bin/sh\nsleep 0.3\n");
  chmodSync(join(dir, "git"), 0o755);
  process.env.PATH = `${dir}${delimiter}${previousPath}`;
  console.warn = (message: string) => { warnings.push(message); };
  // Two calls in one function, a rev-parse and a rev-list, on a path whose newline must not reach the log.
  try { compareWithOriginMain(join(dir, "odd\nrepo")); }
  finally { console.warn = warn; process.env.PATH = previousPath; rmSync(dir, { recursive: true, force: true }); }

  const text = renderMetrics({ runs: [], reviews: [], cards: [], closes: [] }, { runs: 0, reviews: 0, pullRequests: 0, work: [] }, "1", blockingStats());
  for (const site of ["origin.compareWithOriginMain.rev-parse", "origin.compareWithOriginMain.rev-list"]) {
    const series = (suffix: string, le?: string) => `topiary_blocking_call_duration_seconds_${suffix}{site="${site}"${le ? `,le="${le}"` : ""}}`;
    assert.equal(sample(text, series("count")), 1, site);
    assert.equal(sample(text, series("bucket", "0.25")), 0, site);
    assert.equal(sample(text, series("bucket", "+Inf")), 1, site);
    assert.ok(sample(text, series("sum"))! >= 0.3, site);
  }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /^Blocking call at origin\.compareWithOriginMain\.rev-parse took \d+ ms$/);
  assert.match(warnings[1], /^Blocking call at origin\.compareWithOriginMain\.rev-list took \d+ ms$/);
});

test("every blocking call site label is used once, and starts with its file's name", () => {
  const seen = new Map<string, string>();
  for (const file of readdirSync("server").filter(name => name.endsWith(".ts"))) {
    for (const [, site] of readFileSync(join("server", file), "utf8").matchAll(/(?:execFileSync|spawnSync|gitCommand|git|gitOut|isAncestor|hasCommit|clean|revParse)\("([^"]+)"/g)) {
      assert.ok(site.startsWith(`${file.replace(/\.ts$/, "")}.`), `${site} in ${file}`);
      assert.equal(seen.get(site), undefined, `${site} is used twice`);
      seen.set(site, file);
    }
  }
  assert.ok(seen.size > 100, `found only ${seen.size} sites`);
});

test("a stall that ends in a scrape is counted in that scrape's window only", async () => {
  blockingStats();
  const end = performance.now() + 300;
  while (performance.now() < end) { /* Block the event loop. */ }
  // No timer has run since the stall: the scrape itself must count it.
  const stalled = blockingStats().eventLoop;
  assert.ok(stalled.max >= 0.25, `max was ${stalled.max}`);
  // Wait until the sampler has run again, which is when a double count would show.
  let next = blockingStats().eventLoop;
  while (next.max === 0) { await new Promise(resolve => setTimeout(resolve, 5)); next = blockingStats().eventLoop; }
  assert.ok(next.max < 0.25, `the stall was counted again: max ${next.max}`);
});

async function freePort() {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return port;
}

test("the server serves /metrics only with TOPIARY_METRICS=1", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-metrics-api-"));
  const port = await freePort();
  const start = (metrics: string) => spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), TOPIARY_METRICS: metrics },
  });
  const up = async (child: ReturnType<typeof start>) => { const deadline = Date.now() + 8000; while (true) { try { await fetch(`http://127.0.0.1:${port}/api/boards`); return; } catch { if (Date.now() > deadline || child.exitCode !== null) throw new Error("server did not start"); await new Promise(r => setTimeout(r, 25)); } } };
  const stop = (child: ReturnType<typeof start>) => new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill("SIGTERM"); });
  try {
    let child = start(""); await up(child);
    assert.equal((await fetch(`http://127.0.0.1:${port}/metrics`)).status, 404);
    await stop(child);

    child = start("1"); await up(child);
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
    const text = await response.text();
    assert.match(text, /^topiary_info\{version="[^"]+"\} 1$/m);
    assert.equal(sample(text, "topiary_active_runs"), 0);
    // Startup reads the commit it runs with a blocking Git call, and the event loop has been sampled since.
    assert.match(text, /^topiary_blocking_call_duration_seconds_count\{site="index\.version\.log"\} 1$/m);
    assert.ok(sample(text, 'topiary_event_loop_delay_seconds{quantile="1"}')! > 0);
    await stop(child);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
