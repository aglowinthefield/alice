import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";

// An open browser tab holds a chat event stream. If shutdown leaves it open, the process never exits, systemd never
// restarts it, and the tab keeps talking to a server whose database is closed.
// Windows cannot deliver SIGTERM (child.kill() ends the process outright), so there the same shutdown is asked for over IPC.
test("a shutdown request exits the server even while a chat event stream is open", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-shutdown-"));
  const repo = join(home, "code", "alpha"), dataDir = join(home, "data");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const { child, url, output } = await startServer({ HOME: home, TOPIARY_DATA_DIR: dataDir });
  try {
    const post = async (path: string, input: unknown) => (await fetch(`${url}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })).json();
    const boardId = (await post("/boards", { repo })).id;
    const chatId = (await post(`/boards/${boardId}/chats`, {})).id;
    const stream = httpRequest(`${url}/api/boards/${boardId}/chats/${chatId}/events?viewer=test&looking=1`);
    stream.on("error", () => undefined);
    await new Promise<void>(resolve => { stream.on("response", response => { response.resume(); resolve(); }); stream.end(); });

    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    if (process.platform === "win32") child.send({ type: "shutdown" }); else child.kill("SIGTERM");
    const result = await Promise.race([exited, new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 10_000))]);
    stream.destroy();
    assert.notEqual(result, "hung", `server did not exit after the shutdown request: ${output()}`);
    assert.equal(result, 0, `server exited with ${result}: ${output()}`);
  } finally {
    child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});
