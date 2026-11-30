import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { machineChecks } from "../server/doctor.js";
import { PI_INSTALL_URL } from "../shared/pi.js";

/** This machine's environment with no global or system Git identity, and no Pi, gh or Worktrunk. */
function bareEnv(dir: string): NodeJS.ProcessEnv {
  const config = join(dir, "gitconfig");
  writeFileSync(config, "");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(name)));
  return { ...env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true",
    TOPIARY_PI_BIN: "topiary-no-such-pi", TOPIARY_GH_BIN: "topiary-no-such-gh", TOPIARY_WT_BIN: "topiary-no-such-wt", TOPIARY_DATA_DIR: join(dir, "data") };
}

/** A shell script standing in for Pi: \`--version\` and \`--list-models\` run the given bodies. */
function fakePi(dir: string, version: string, listModels: string) {
  const path = join(dir, "pi");
  writeFileSync(path, `#!/bin/sh\ncase "$1" in\n  --version) ${version} ;;\n  --list-models) ${listModels} ;;\nesac\n`);
  chmodSync(path, 0o755);
  return path;
}

test("a missing Git identity fails with the commands that set one, and every problem names its fix", async t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checks = await machineChecks(bareEnv(dir), []);
  assert.deepEqual(checks.map(check => [check.name, check.status]), [
    ["node", "pass"], ["git", "pass"], ["git identity", "fail"], ["pi", "fail"], ["worktrunk", "warn"], ["gh", "warn"], ["data dir", "pass"],
  ]);
  const fix = (name: string) => checks.find(check => check.name === name)?.fix ?? "";
  assert.match(fix("git identity"), /`git config --global user\.name "Your Name"` and `git config --global user\.email you@example\.com`/);
  assert.ok(fix("pi").includes(PI_INSTALL_URL), "a missing Pi links its install docs");
  assert.match(fix("worktrunk"), /https:\/\/worktrunk\.dev/);
  assert.match(fix("gh"), /`gh auth login`/);
  assert.equal(fix("data dir"), "", "a passing check has nothing to fix");
});

test("gh fails only once a board uses GitHub pull requests", async t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gh = (await machineChecks(bareEnv(dir), [{ repo: "/code/widgets", integration: "github-pr" }])).find(check => check.name === "gh");
  assert.equal(gh?.status, "fail");
  assert.match(gh?.detail ?? "", /needed by \/code\/widgets/);
});

test("an identity set only in the repository the server runs from does not pass", async t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-doctor-"));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  const repo = join(dir, "checkout"), env = bareEnv(dir);
  execFileSync("git", ["init", "-q", repo], { env });
  execFileSync("git", ["-C", repo, "config", "user.name", "Checkout Only"], { env });
  execFileSync("git", ["-C", repo, "config", "user.email", "checkout@example.com"], { env });
  process.chdir(repo);
  assert.equal(execFileSync("git", ["var", "GIT_COMMITTER_IDENT"], { env, encoding: "utf8" }).startsWith("Checkout Only"), true, "Git does see the checkout's identity from inside it");
  const identity = (await machineChecks(env, [])).find(check => check.name === "git identity");
  assert.equal(identity?.status, "fail");
});

test("Pi that exits with an error names the command to run for each failing step", { skip: process.platform === "win32" && "fake Pi is a shell script" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = await machineChecks({ ...bareEnv(dir), TOPIARY_PI_BIN: fakePi(dir, "echo boom >&2; exit 3", "exit 0") }, []);
  const pi = broken.find(check => check.name === "pi");
  assert.equal(pi?.status, "fail");
  assert.match(pi?.detail ?? "", /--version failed: boom/);
  assert.match(pi?.fix ?? "", /--version` in a terminal/);
  const noModels = await machineChecks({ ...bareEnv(dir), TOPIARY_PI_BIN: fakePi(dir, "echo 1.7.0", "echo 'no provider configured' >&2; exit 1") }, []);
  const models = noModels.find(check => check.name === "pi models");
  assert.equal(models?.status, "fail");
  assert.match(models?.detail ?? "", /--list-models failed: no provider configured/);
  assert.match(models?.fix ?? "", /--list-models` in a terminal.*`\/login`/);
});

test("Pi that lists no models but exits 0 fails the models check", { skip: process.platform === "win32" && "fake Pi is a shell script" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checks = await machineChecks({ ...bareEnv(dir), TOPIARY_PI_BIN: fakePi(dir, "echo 1.7.0", "echo 'No models available. Use /login or set an API key environment variable.'") }, []);
  const models = checks.find(check => check.name === "pi models");
  assert.equal(models?.status, "fail");
  assert.match(models?.fix ?? "", /`\/login`/);
});
