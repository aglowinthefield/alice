import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Webhook, isWebhookUrl, webhookTarget, type WebhookTarget } from "../server/webhook.js";

/** A board whose finished runs go to `target`. `run` finishes a run of a new card and returns the run. */
function boardFixture(target: (url: string) => WebhookTarget | undefined, url = "") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-webhook-")), repo = join(dir, "repo");
  mkdirSync(repo); execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const board = new Board(join(dir, "board.sqlite")); board.addRepo(repo);
  const webhook = new Webhook(board, () => target(url));
  const run = (status: "review" | "failed" | "interrupted") => {
    const card = board.createCard({ repo, title: `Add a ${status} line`, body: "" });
    board.setStatus(card.id, "ready");
    const claimed = board.claim(card.id);
    board.finish(claimed.id, status as "review", status === "failed" ? "boom" : undefined);
    return { ...claimed, status, cardId: card.id };
  };
  return { repo, webhook, run, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** The same board posting to a local HTTP server. `next()` resolves with the next request the server receives. */
async function serverFixture(format: WebhookTarget["format"]) {
  const waiting: ((post: { type: string; body: any }) => void)[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", chunk => { data += chunk; });
    req.on("end", () => { res.writeHead(204).end(); waiting.shift()?.({ type: req.headers["content-type"] ?? "", body: JSON.parse(data) }); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const fixture = boardFixture(url => ({ url, format }), `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
  const next = () => new Promise<{ type: string; body: any }>(resolve => waiting.push(resolve));
  return { ...fixture, next, close: async () => { await new Promise(resolve => server.close(resolve)); fixture.close(); } };
}

test("posts finished and failed runs as JSON, and skips interrupted ones", async () => {
  const { repo, next, run, close } = await serverFixture("json");
  let post = next();
  run("interrupted");
  const finishedRun = run("review");
  const finished = await post;
  assert.equal(finished.type, "application/json");
  assert.equal(finished.body.event, "run.finished");
  assert.equal(finished.body.title, "Ready for review: Add a review line");
  assert.deepEqual(finished.body.card, { id: finishedRun.cardId, title: "Add a review line", repo });
  assert.equal(finished.body.run.status, "review");
  assert.equal(finished.body.run.attempt, 1);
  post = next(); run("failed");
  const failed = (await post).body;
  assert.equal(failed.event, "run.failed");
  assert.equal(failed.title, "Run failed: Add a failed line");
  assert.equal(failed.detail, "boom");
  await close();
});

test("posts finished and failed runs as Discord embeds", async () => {
  const { next, run, close } = await serverFixture("discord");
  let post = next(); run("review");
  const finished = (await post).body;
  assert.equal(finished.embeds[0].title, "Ready for review: Add a review line");
  assert.equal(finished.embeds[0].color, 0x2ecc71);
  assert.deepEqual(finished.allowed_mentions, { parse: [] });
  post = next(); run("failed");
  const failed = (await post).body;
  assert.equal(failed.embeds[0].title, "Run failed: Add a failed line");
  assert.equal(failed.embeds[0].description, "boom");
  assert.equal(failed.embeds[0].footer.text, "attempt 1 · $0.00");
  await close();
});

test("Settings wins, then TOPIARY_DISCORD_WEBHOOK_URL, then ALICE_DISCORD_WEBHOOK_URL, both in Discord format", () => {
  const topiary = "https://discord.com/api/webhooks/1/a", alice = "https://discord.com/api/webhooks/2/b", none = { webhookUrl: "", webhookFormat: "json" as const };
  const env = { TOPIARY_DISCORD_WEBHOOK_URL: topiary, ALICE_DISCORD_WEBHOOK_URL: alice };
  assert.deepEqual(webhookTarget({ webhookUrl: "https://example.com/hook", webhookFormat: "json" }, env), { url: "https://example.com/hook", format: "json" });
  assert.deepEqual(webhookTarget(none, env), { url: topiary, format: "discord" });
  assert.deepEqual(webhookTarget(none, { ALICE_DISCORD_WEBHOOK_URL: alice }), { url: alice, format: "discord" });
  assert.equal(webhookTarget(none, {}), undefined);
});

test("only http(s) URLs without credentials count as webhooks", () => {
  assert.equal(isWebhookUrl("http://127.0.0.1:8080/hook"), true);
  assert.equal(isWebhookUrl("https://user:hunter2@example.com/hook"), false);
  assert.equal(isWebhookUrl("https://user@example.com/hook"), false);
  assert.equal(isWebhookUrl("ftp://example.com/hook"), false);
  assert.equal(isWebhookUrl("not a url"), false);
});

test("an environment URL with credentials is refused before fetch, and the error never repeats it", async () => {
  const env = { ALICE_DISCORD_WEBHOOK_URL: "https://user:hunter2@127.0.0.1:1/hook" };
  const logged: string[] = [], error = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.join(" ")); };
  const { webhook, run, close } = boardFixture(() => webhookTarget({ webhookUrl: "", webhookFormat: "json" }, env));
  try {
    const finished = run("review");
    await assert.rejects(webhook.finished(finished), (thrown: Error) => thrown.message.includes("without a username or password") && !thrown.message.includes("hunter2"));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(logged.some(line => line.includes("without a username or password")), logged.join("\n"));
    assert.ok(!logged.some(line => line.includes("hunter2")), logged.join("\n"));
  } finally { console.error = error; close(); }
});
