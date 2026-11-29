import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

/** Resolves once the server answers, and fails at once if it exits first. */
async function started(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const backstop = Date.now() + 60_000;
  while (true) {
    try { await fetch(`${url}/api/boards`); return; }
    catch {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Server exited before it started: ${output()}`);
      if (Date.now() > backstop) throw new Error(`Server did not start within 60 seconds: ${output()}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

/** A tool that logs each call to `calls` and answers slowly, so requests sent together overlap its run. */
function fakeTool(dir: string, name: string, calls: string, answer: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> "${calls}"\nsleep 0.3\n${answer}\n`);
  chmodSync(path, 0o755);
  return path;
}

const skip = { skip: process.platform === "win32" && "the fake tools are shell scripts" };

/** Starts a server whose Pi, gh and Worktrunk are fake tools with the given answers. */
async function startServer(t: import("node:test").TestContext, answers: { pi: string; gh: string; wt: string }, env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "topiary-setup-server-"));
  const bin = join(home, "bin"), calls = join(home, "calls.txt");
  mkdirSync(bin);
  writeFileSync(calls, "");
  const gitconfig = join(home, "gitconfig");
  writeFileSync(gitconfig, "[user]\n\tname = Setup Test\n\temail = setup@example.com\n");
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port),
      GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1",
      TOPIARY_PI_BIN: fakeTool(bin, "pi", calls, answers.pi),
      TOPIARY_GH_BIN: fakeTool(bin, "gh", calls, answers.gh),
      TOPIARY_WT_BIN: fakeTool(bin, "wt", calls, answers.wt),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  t.after(() => { child.kill(); rmSync(home, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  await started(url, child, () => output);
  return { url, home, calls, gitconfig };
}

const working = { pi: `case "$1" in --version) echo 1.7.0 ;; *) printf 'provider model\\nacme small\\n' ;; esac`, gh: "echo signed in", wt: "echo wt v0.81.0" };

test("setup's routes: requests share one doctor run on fake tools, and the repository check reports a missing first commit", skip, async t => {
  const { url, home, calls, gitconfig } = await startServer(t, working);
  const answers = await Promise.all(Array.from({ length: 5 }, () => fetch(`${url}/api/doctor`).then(res => res.json())));
  for (const answer of answers) assert.deepEqual(answer, answers[0], "every request gets the same run's checks");
  assert.deepEqual(answers[0].map((check: { name: string; status: string }) => [check.name, check.status]), [
    ["node", "pass"], ["git", "pass"], ["git identity", "pass"], ["pi", "pass"], ["pi models", "pass"], ["worktrunk", "pass"], ["gh", "pass"], ["data dir", "pass"],
  ]);
  // A request right after the run finishes reuses it too.
  await fetch(`${url}/api/doctor`).then(res => res.json());
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").sort(), ["gh auth status", "pi --list-models", "pi --version", "wt --version"], "each tool ran once");

  const repo = join(home, "fresh");
  execFileSync("git", ["init", "-q", repo]);
  const root = async () => (await fetch(`${url}/api/repository-root?path=${encodeURIComponent(repo)}`)).json();
  assert.equal((await root()).hasCommit, false, "a fresh git init has nothing to run from");
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "First commit"], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitconfig } });
  assert.equal((await root()).hasCommit, true);
});

test("a provider key that Pi prints in its error never reaches the browser", skip, async t => {
  const key = "sk-ant-api03-setup-test-secret-0123456789";
  const { url } = await startServer(t, { ...working, pi: `case "$1" in --version) echo 1.7.0 ;; *) echo "401 invalid x-api-key $ANTHROPIC_API_KEY" >&2; exit 1 ;; esac` }, { ANTHROPIC_API_KEY: key });
  const body = await (await fetch(`${url}/api/doctor`)).text();
  const models = JSON.parse(body).find((check: { name: string }) => check.name === "pi models");
  assert.equal(models.status, "fail");
  assert.match(models.detail, /invalid x-api-key \[redacted\]/, "the error still shows, with the key hidden");
  assert.ok(!body.includes(key), "the key is nowhere in the response");
});
