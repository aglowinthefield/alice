import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { startServer } from "./server.js";

test("POST /start during a drain answers 202 queued, starts no run, and persists the start", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-drain-"));
  const repo = join(home, "code", "alpha"), dataDir = join(home, "data");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  // The server's IPC channel lets the test play the dev supervisor and send the drain message.
  const { child, url } = await startServer({ HOME: home, TOPIARY_DATA_DIR: dataDir });
  try {
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    };
    const boardId = (await request("/boards", "POST", { repo })).data.id;
    const ready = (await request(`/boards/${boardId}/cards`, "POST", { title: "Ready", body: "" })).data;
    const triage = (await request(`/boards/${boardId}/cards`, "POST", { title: "Triage", body: "" })).data;
    assert.equal((await request(`/boards/${boardId}/cards/${ready.id}/status`, "POST", { status: "ready" })).status, 200);

    const drained = new Promise<void>(resolve => child.on("message", (message: { type?: string }) => { if (message.type === "drained") resolve(); }));
    child.send({ type: "drain" });
    await drained;
    assert.equal((await request("/status")).data.draining, true);

    const queued = await request(`/boards/${boardId}/cards/${ready.id}/start`, "POST");
    assert.equal(queued.status, 202);
    assert.deepEqual(queued.data, { queued: true, cardId: ready.id });
    assert.deepEqual((await request(`/boards/${boardId}/cards/${ready.id}/runs`)).data, [], "no run starts while draining");
    assert.equal((await request(`/boards/${boardId}/cards/${triage.id}/start`, "POST")).status, 400, "a Triage card cannot be queued");

    // The queue survives the restart: the next process reads it from the database.
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
    const board = new Board(join(dataDir, "topiary.sqlite"));
    try { assert.deepEqual(board.takeQueuedStarts(), [ready.id]); } finally { board.close(); }
  } finally {
    child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});
