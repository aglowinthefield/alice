import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardBranch } from "../server/legacy-names.js";
import { adoptLegacyStorage } from "../src/legacy-storage.js";
import { adoptLegacyEnv, databaseFile } from "../server/data-dir.js";
import { writeFileSync } from "node:fs";

test("a card works on topiary/<id>, or on the alice/<id> or bakery/<id> branch its open PR already has", () => {
  const repo = mkdtempSync(join(tmpdir(), "topiary-branch-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  try {
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
    assert.equal(cardBranch(repo, "new"), "topiary/new");
    git("branch", "bakery/old");
    assert.equal(cardBranch(repo, "old"), "bakery/old");
    git("branch", "alice/old");
    assert.equal(cardBranch(repo, "old"), "alice/old", "a newer name wins when both exist");
    git("branch", "topiary/old");
    assert.equal(cardBranch(repo, "old"), "topiary/old");
    git("update-ref", "refs/remotes/origin/alice/pushed", "HEAD");
    assert.equal(cardBranch(repo, "pushed"), "alice/pushed", "a PR branch only on origin counts too");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("settings saved under Alice's storage keys carry over to Topiary's once, never over a newer one", () => {
  const map = new Map<string, string>([["alice-view", "board"], ["alice-diff-theme", "one"], ["topiary-diff-theme", "github"]]);
  const storage = {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  } as Storage;
  adoptLegacyStorage(storage);
  assert.equal(map.get("topiary-view"), "board");
  assert.equal(map.get("alice-view"), "board", "the old key stays");
  assert.equal(map.get("topiary-diff-theme"), "github");
  map.delete("topiary-view");
  adoptLegacyStorage(storage);
  assert.equal(map.get("topiary-view"), undefined, "a setting cleared after the copy stays cleared");
});

test("ALICE_* settings fill their TOPIARY_* names, and a TOPIARY_* setting wins", () => {
  const env: NodeJS.ProcessEnv = { ALICE_PORT: "4317", ALICE_HOST: "old", TOPIARY_HOST: "new", PATH: "/bin" };
  adoptLegacyEnv(env);
  assert.equal(env.TOPIARY_PORT, "4317");
  assert.equal(env.TOPIARY_HOST, "new");
});

test("a data dir holding only alice.sqlite keeps it, and a new one gets topiary.sqlite", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-db-"));
  try {
    assert.equal(databaseFile(dir), join(dir, "topiary.sqlite"));
    writeFileSync(join(dir, "alice.sqlite"), "");
    assert.equal(databaseFile(dir), join(dir, "alice.sqlite"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
