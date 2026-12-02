import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { boardSettings } from "../server/schemas.js";
import { repoColors, repoIcons } from "../src/repo-appearance.js";

// docs/openapi.json tells a client what to send for a call to succeed, including the inputs a handler reads from the
// query string and the body fields it checks only after its lookups. The build fails when the file is stale, so these
// checks read the checked-in file, and judge example requests by the JSON Schema a client would use.
type Schema = Record<string, unknown> & { title?: string; description?: string; anyOf?: Schema[] };
type Operation = {
  parameters?: { name: string; in: string; required: boolean }[];
  requestBody?: { required: boolean; content: Record<string, { schema?: Schema }> };
};
const document = JSON.parse(readFileSync("docs/openapi.json", "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
  components: unknown;
};
const operation = (method: string, path: string) => document.paths[path][method];
const query = (method: string, path: string) =>
  Object.fromEntries(
    (operation(method, path).parameters ?? []).filter((item) => item.in === "query").map((item) => [item.name, item.required]),
  );
const body = (method: string, path: string) => operation(method, path).requestBody!.content["application/json"].schema!;
/** Whether the documented request body schema accepts `value`. */
const accepts = (method: string, path: string, value: unknown) =>
  z.fromJSONSchema({ ...body(method, path), components: document.components } as never).safeParse(value).success;
const verdicts = (method: string, path: string, examples: unknown[]) => examples.map((value) => accepts(method, path, value));

test("the contract documents every query parameter a handler reads, and which are required", () => {
  assert.deepEqual(query("get", "/api/repository-root"), { path: true });
  assert.deepEqual(query("get", "/api/boards/{board}/cards/{card}/follow-ups"), { runId: true });
  assert.deepEqual(query("get", "/api/logs"), { after: false });
  assert.deepEqual(query("get", "/api/path-suggestions"), { path: false });
  assert.deepEqual(query("get", "/api/stats"), { days: false, repo: false });
  assert.deepEqual(query("get", "/api/boards/{board}/cards/{card}/review"), { fingerprint: false });
  assert.deepEqual(query("get", "/api/boards/{board}/chats/{chat}/events"), { viewer: false, looking: false });
  assert.deepEqual(query("post", "/api/boards/{board}/uploads"), { name: true });
  assert.deepEqual(query("post", "/api/boards/{board}/cards/{card}/attachments"), { name: true, run: false });
});

test("board settings are documented as one group per request, and the document agrees with the server on examples", () => {
  const icon = repoIcons[0], color = Object.keys(repoColors)[0];
  const valid = [
    { icon, color },
    { runCostLimit: null },
    { runTimeoutMinutes: 60, runCostLimit: 5 },
    { autoPickupEnabled: true },
    { pickupDailyLimit: 3 },
    { autoPickupEnabled: true, autoPickupToggle: true, pickupDailyLimit: 3 },
    { autoPickupEnabled: false, autoPickupToggle: true },
    { autoReviewEnabled: true, verificationCommand: "npm test" },
    { staleReviewDays: 0 },
    { integration: "github-pr" },
  ];
  const invalid = [
    {},
    { icon },
    { icon, color, staleReviewDays: 3 },
    { autoPickupEnabled: true, pickupDailyLimit: 3 },
    { autoPickupToggle: true, pickupDailyLimit: 3 },
    { autoPickupEnabled: true, autoPickupToggle: false },
    { pickupConcurrency: 9 },
    { integration: "svn" },
    { verificationCommand: "npm test" },
    { nonsense: 1 },
  ];
  const path = "/api/boards/{board}/settings";
  assert.deepEqual(verdicts("patch", path, valid), valid.map(() => true));
  assert.deepEqual(verdicts("patch", path, invalid), invalid.map(() => false));
  // The server's own check reaches the same verdict on every example.
  for (const value of [...valid, ...invalid])
    assert.equal(boardSettings.safeParse(value).success, accepts("patch", path, value), JSON.stringify(value));
});

test("Approve is documented as three bodies: agent-approved on local boards, a fingerprint on either, and a GitHub pull request's text together", () => {
  const path = "/api/boards/{board}/cards/{card}/approve", fingerprint = "a".repeat(64);
  const branches = body("post", path).anyOf!;
  assert.deepEqual(branches.map((item) => item.description?.split(":")[0]), ["Local boards only", "Either board", "GitHub boards only"]);
  const valid = [{ agentApproved: true }, { fingerprint }, { fingerprint, title: "Add the thing", body: "Why" }];
  const invalid = [
    {},
    { agentApproved: false },
    { fingerprint: "not a fingerprint" },
    { fingerprint, title: "Add the thing" },
    { fingerprint, body: "Why" },
    { title: "Add the thing", body: "Why" },
  ];
  assert.deepEqual(verdicts("post", path, valid), valid.map(() => true));
  assert.deepEqual(verdicts("post", path, invalid), invalid.map(() => false));
});

test("bodies a handler checks after its lookups are documented as the call needs them", () => {
  const fingerprint = "b".repeat(64);
  const cases: [string, string, unknown[], unknown[]][] = [
    ["post", "/api/boards/{board}/cards/{card}/pr-draft", [{ fingerprint }], [{}, { fingerprint: "x" }]],
    ["post", "/api/boards/{board}/resolve-create", [{ idempotencyKey: "k1" }], [{}, { idempotencyKey: "" }]],
    ["post", "/api/boards/{board}/cards", [{ title: "T", body: "", dependsOn: ["c1"], triage: true }], [{ title: "T", body: "", dependsOn: "c1" }]],
    ["post", "/api/boards/{board}/cards/{card}/status", [{ status: "ready", withDependencies: true }], [{ status: "ready", withDependencies: "yes" }]],
    ["post", "/api/telemetry/doctor", [{ checks: ["pi"] }, {}], [{ checks: "pi" }]],
  ];
  for (const [method, path, valid, invalid] of cases) {
    assert.deepEqual(verdicts(method, path, valid), valid.map(() => true), path);
    assert.deepEqual(verdicts(method, path, invalid), invalid.map(() => false), path);
  }
});

test("both raw uploads take the file's own media type", () => {
  for (const path of ["/api/boards/{board}/uploads", "/api/boards/{board}/cards/{card}/attachments"]) {
    const upload = operation("post", path).requestBody!;
    assert.deepEqual(Object.keys(upload.content), ["*/*"]);
    assert.match((upload as { description?: string }).description ?? "", /own media type as Content-Type/);
  }
});
