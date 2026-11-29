import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { machineChecks } from "../server/doctor.js";

/** This machine's environment with no Git identity anywhere, and no Pi, gh or Worktrunk. */
function bareEnv(dir: string): NodeJS.ProcessEnv {
  const config = join(dir, "gitconfig");
  writeFileSync(config, "");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(name)));
  // Command-line level config beats the repository's own, so an empty name and email hide any identity it sets.
  return { ...env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true", GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "", GIT_CONFIG_KEY_2: "user.email", GIT_CONFIG_VALUE_2: "",
    TOPIARY_PI_BIN: "topiary-no-such-pi", TOPIARY_GH_BIN: "topiary-no-such-gh", TOPIARY_WT_BIN: "topiary-no-such-wt", TOPIARY_DATA_DIR: join(dir, "data") };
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
  assert.match(fix("pi"), /https:\/\/pi\.dev/);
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
