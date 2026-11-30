import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

test("the route table checks bodies against their schemas and answers only declared routes", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-routes-"));
  const repo = join(home, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), TOPIARY_PI_BIN: join(home, "no-pi"), TOPIARY_GH_BIN: join(home, "no-gh"), TOPIARY_WT_BIN: "" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  const url = `http://127.0.0.1:${port}/api`;
  const send = async (path: string, method: string, type: string, text: string) => {
    const response = await fetch(url + path, { method, headers: { "Content-Type": type }, body: text });
    return { status: response.status, data: await response.json() as any };
  };
  const call = async (path: string, method = "GET", input?: unknown) => {
    const response = await fetch(url + path, { method, headers: input === undefined ? undefined : { "Content-Type": "application/json" }, body: input === undefined ? undefined : JSON.stringify(input) });
    return { status: response.status, data: await response.json() as any };
  };
  try {
    const deadline = Date.now() + 60_000;
    while (true) {
      try { await fetch(`${url}/boards`); break; }
      catch {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Server did not start: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    const board = (await call("/boards", "POST", { repo })).data;
    const cards = `/boards/${board.id}/cards`;
    const card = (await call(cards, "POST", { title: "Routed", body: "" })).data;

    // A body that fails its schema answers 400 with the old message and Zod's issues, naming the field.
    const fails = async (path: string, method: string, input: unknown, field: (string | number)[], message: string | RegExp) => {
      const answer = await call(path, method, input);
      assert.equal(answer.status, 400, `${method} ${path} ${JSON.stringify(input)}`);
      if (typeof message === "string") assert.equal(answer.data.error, message); else assert.match(answer.data.error, message);
      assert.deepEqual(answer.data.issues[0].path, field, answer.data.error);
    };
    const settings = `/boards/${board.id}/settings`, chats = `/boards/${board.id}/chats`;
    await fails(cards, "POST", { title: "", body: "" }, ["title"], "Title and description are required");
    await fails(cards, "POST", { title: "Hi", body: "", priority: "soon" }, ["priority"], "Priority must be a whole number from -100 to 100, or low, normal, high, or urgent");
    await fails(cards, "POST", { title: "Hi", body: "", priority: 101 }, ["priority"], "Priority must be a whole number from -100 to 100, or low, normal, high, or urgent");
    await fails(cards, "POST", { title: "Hi", body: "", source: "Hermes!" }, ["source"], /^Source must be a lower-case name/);
    await fails(cards, "POST", { title: "Hi", body: "", source: "plan" }, ["source"], "Source plan is set by Topiary itself");
    await fails(`${cards}/${card.id}/status`, "POST", { status: "running" }, ["status"], "Status must be triage, ready, or done");
    await fails(chats, "POST", { model: "has space" }, ["model"], /^chat\.model must be a Pi model pattern/);
    await fails(chats, "POST", { thinking: "loud" }, ["thinking"], /^chat\.thinking must be empty or one of off,/);
    await fails("/settings", "PATCH", { agentModels: { work: { thinking: "loud" } } }, ["agentModels", "work", "thinking"], /^agentModels\.work\.thinking must be empty/);
    await fails("/settings", "PATCH", { agentModels: { lunch: {} } }, ["agentModels"], "Unknown agent phase: lunch");
    // A schema failure is a 400 whatever its message says, even one that reads like a missing record.
    await fails("/settings", "PATCH", { agentModels: { "not found": {} } }, ["agentModels"], "Unknown agent phase: not found");
    await fails(settings, "PATCH", { agentModels: { retry: { model: 7 } } }, ["agentModels", "retry", "model"], /^agentModels\.retry\.model must be a Pi model pattern/);
    await fails(settings, "PATCH", { integration: "svn" }, ["integration"], "Integration must be local or github-pr");
    await fails(settings, "PATCH", { sharedCaches: ["turbo", "nx"] }, ["sharedCaches", 1], /^Unknown shared cache "nx"; known caches are /);
    await fails(settings, "PATCH", { staleReviewDays: 1.5 }, ["staleReviewDays"], /^Stale review days must be a whole number/);
    await fails(settings, "PATCH", { staleReviewDays: -1 }, ["staleReviewDays"], /^Stale review days must be a whole number/);
    await fails(settings, "PATCH", { pickupConcurrency: 9 }, ["pickupConcurrency"], "Auto-pickup concurrency must be between 1 and 4");
    await fails(settings, "PATCH", { autoReviewMaxFiles: -1 }, ["autoReviewMaxFiles"], "Auto-review file limit must be 0 (no limit) or at most 100000");
    await fails("/settings", "PATCH", { maxActiveAgents: 999 }, ["maxActiveAgents"], "Agents at once must be 0 (automatic) or from 1 to 32");
    await fails(settings, "PATCH", { icon: "rocket", color: "violet" }, ["icon"], "Invalid repository icon or color");
    // Board settings come one group per request: a group's required keys together, and not mixed with another group.
    await fails(settings, "PATCH", { autoPickupEnabled: false, pickupConcurrency: 1 }, ["autoPickupToggle"], /^Send autoPickupEnabled on its own/);
    await fails(settings, "PATCH", { pickupConcurrency: 1, autoPickupToggle: true }, ["autoPickupToggle"], "autoPickupToggle must be true and sent with autoPickupEnabled");
    await fails(settings, "PATCH", { autoPickupEnabled: false, theme: "x" }, ["theme"], "Update auto-pickup separately from other board settings");
    await fails(settings, "PATCH", { runTimeoutMinutes: 30, icon: "juniper" }, ["icon"], /^Update runTimeoutMinutes \(minutes\) and runCostLimit/);
    await fails(settings, "PATCH", { staleReviewDays: 3, limitsEnabled: true }, ["limitsEnabled"], "Update staleReviewDays separately from other board settings");
    await fails(settings, "PATCH", { icon: "juniper" }, ["color"], "Specify icon and color together");
    await fails(settings, "PATCH", { verificationCommand: "npm test" }, ["verificationCommand"], "Unknown board setting: verificationCommand");
    // Groups are read from the request's own keys before any value is checked: an own __proto__ still mixes, and an
    // invalid value in the other group does not hide the mix.
    await fails(settings, "PATCH", JSON.parse('{"staleReviewDays":3,"__proto__":null}'), ["__proto__"], "Update staleReviewDays separately from other board settings");
    await fails(settings, "PATCH", { staleReviewDays: 3, limitsEnabled: "x" }, ["limitsEnabled"], "Update staleReviewDays separately from other board settings");
    await fails("/boards", "POST", { repo: "   " }, ["repo"], "Repository path is required");
    await fails(`/boards/${board.id}`, "PATCH", { repo: " " }, ["repo"], "Repository path is required");
    // The toggle travels with limits when the caller marks it, and verificationCommand from older clients rides along with autoReviewEnabled.
    assert.equal((await call(settings, "PATCH", { autoPickupEnabled: false, autoPickupToggle: true, pickupConcurrency: 1 })).status, 200);
    assert.equal((await call(settings, "PATCH", { autoReviewEnabled: false, verificationCommand: "npm test" })).status, 200);

    // Start reads options only from a JSON body: any other body means none, and JSON must parse, whitespace included.
    const startOf = (id: string) => `${cards}/${id}/start`;
    assert.equal((await send(startOf(card.id), "POST", "text/plain", "currentMain please")).data.error, "Move this card to Ready before starting a run");
    const ready = (await call(cards, "POST", { title: "Ready to run", body: "" })).data;
    assert.equal((await call(`${cards}/${ready.id}/status`, "POST", { status: "ready" })).status, 200);
    const blank = await send(startOf(ready.id), "POST", "application/json", "   ");
    assert.equal(blank.status, 400);
    assert.equal(blank.data.issues, undefined, "a JSON syntax error, not a schema failure");
    assert.deepEqual((await call(`${cards}/${ready.id}/runs`)).data, [], "no run started");
    assert.equal((await call(cards)).data.find((item: { id: string }) => item.id === ready.id).status, "ready", "the card is still Ready");

    // Close's body is optional, but a JSON body that is not an object fails its schema at the root.
    for (const value of [[], 5, null]) await fails(`${cards}/${card.id}/close`, "POST", value, [], "Expected a JSON object");
    await fails(`${cards}/${card.id}/close`, "POST", { from: "ready" }, ["from"], "from must be triage");
    // An optional body may be left out entirely.
    assert.equal((await call(`${cards}/${card.id}/close`, "POST")).status, 200);

    // A repeated idempotency key returns the original card before the new request's dependencies are checked.
    const keyed = await call(cards, "POST", { title: "Keyed", body: "", idempotencyKey: "routes-test" });
    assert.equal(keyed.status, 201);
    const replay = await call(cards, "POST", { title: "Keyed", body: "", idempotencyKey: "routes-test", dependsOn: "not a list" });
    assert.deepEqual([replay.status, replay.data.id], [200, keyed.data.id]);
    await fails(cards, "POST", { title: "New", body: "", idempotencyKey: "routes-test-2", dependsOn: "not a list" }, ["dependsOn"], "dependsOn must be an array of card IDs");
    await fails(cards, "POST", { title: "New", body: "", triage: "yes" }, ["triage"], "triage must be true or false");
    await fails(cards, "POST", { title: "New", body: "", uploads: "x" }, ["uploads"], "uploads must be an array of upload IDs");
    const edited = (await call(cards, "POST", { title: "Edited", body: "" })).data;
    await fails(`${cards}/${edited.id}`, "PATCH", { title: "Edited", body: "", from: "ready" }, ["from"], "from must be triage");
    await fails(`${cards}/${edited.id}`, "PATCH", { title: "Edited", body: "", checked: { title: 1, body: "" } }, ["checked", "title"], "checked must hold the title and body you checked");

    // Pull request fields matter only on GitHub boards: a local board says it merges locally, and its Approve ignores them.
    assert.equal((await call(`${cards}/${card.id}/pr-draft`, "POST", {})).data.error, "This board merges locally; it opens no pull request");
    const approve = await call(`${cards}/${card.id}/approve`, "POST", { fingerprint: "a".repeat(64), title: 7, body: 8 });
    assert.equal(approve.status === 200, false);
    assert.doesNotMatch(approve.data.error, /Pull request title/);
    // On a GitHub board a malformed fingerprint fails its schema before any review fingerprint is taken.
    const githubRepo = join(home, "github");
    mkdirSync(githubRepo);
    execFileSync("git", ["init", "-q", githubRepo]);
    const github = (await call("/boards", "POST", { repo: githubRepo })).data;
    assert.equal((await call(`/boards/${github.id}/settings`, "PATCH", { remoteUrl: "https://github.com/example/routes" })).status, 200);
    assert.equal((await call(`/boards/${github.id}/settings`, "PATCH", { integration: "github-pr" })).status, 200);
    const githubCard = (await call(`/boards/${github.id}/cards`, "POST", { title: "Drafted", body: "" })).data;
    await fails(`/boards/${github.id}/cards/${githubCard.id}/pr-draft`, "POST", { fingerprint: "x" }, ["fingerprint"], "Work changed since review; refresh the diff before approving");

    // Lookups answer 404 before the body is read, and paths, methods or parameters that match no route answer 404.
    assert.equal((await call(`/boards/missing/cards/${card.id}/status`, "POST", { status: "nope" })).data.error, "Board not found");
    assert.equal((await call(`${cards}/missing/status`, "POST", { status: "nope" })).data.error, "Card not found on this board");
    for (const [path, method] of [[`/boards/${board.id}/pull-requests/abc/merge`, "POST"], [cards, "PUT"], [`${cards}/restore`, "POST"], [`${cards}/${card.id}/nonsense`, "POST"], [`${cards}/${card.id}`, "GET"]]) {
      const missing = await call(path, method);
      assert.deepEqual([missing.status, missing.data.error], [404, "Not found"], `${method} ${path}`);
    }
  } finally {
    // Windows has no SIGTERM to send, so the server is asked over IPC there.
    await new Promise<void>(resolve => { child.once("close", () => resolve()); if (process.platform === "win32") child.send({ type: "shutdown" }); else child.kill("SIGTERM"); });
    rmSync(home, { recursive: true, force: true });
  }
});
