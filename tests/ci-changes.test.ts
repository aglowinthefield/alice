import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error plain .mjs script without types
import { changedFiles, plan, windowsBase, windowsTree } from "../scripts/ci-changes.mjs";

const linux = "ubuntu-latest", macos = "macos-latest";

test("docs, Markdown and issue templates alone skip the tests", () => {
  assert.deepEqual(plan(["README.md", "docs/desktop.md", ".github/ISSUE_TEMPLATE/bug.yml"]), { test: false, os: [] });
  // The generated API contract is checked by the build, which runs with the tests.
  assert.equal(plan(["docs/openapi.json"]).test, true);
});

test("the troubleshooting page runs the tests, since one checks it against doctor", () => {
  assert.deepEqual(plan(["docs/troubleshooting.md"]), { test: true, os: [linux] });
});

test("renaming the troubleshooting page to another Markdown file still runs the tests", t => {
  const repo = mkdtempSync(join(tmpdir(), "topiary-ci-changes-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q");
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs", "troubleshooting.md"), "# Troubleshooting\n\n## `pi`\n\nInstall Pi.\n");
  git("add", "."); git("commit", "-qm", "page");
  git("mv", "docs/troubleshooting.md", "docs/help.md"); git("commit", "-qm", "rename");
  assert.deepEqual(changedFiles(repo).sort(), ["docs/help.md", "docs/troubleshooting.md"], "the old path is listed, not only the rename's destination");
  assert.equal(plan(changedFiles(repo)).test, true);
});

test("a test and a dev dependency run on Linux only", () => {
  assert.deepEqual(plan(["README.md", "tests/stats.test.ts", "package.json", "package-lock.json"]), { test: true, os: [linux] });
});

test("OS-sensitive code adds macOS", () => {
  for (const file of ["server/platform.ts", "server/worker.ts", "server/integration.ts", "src/review.tsx", "shared/wire.ts", "desktop/index.html", "src-tauri/Cargo.toml", "tests/chat-ui.test.ts"]) {
    assert.deepEqual(plan(["README.md", file]), { test: true, os: [linux, macos] }, file);
  }
});

test("a change to the CI plan itself runs everywhere, and an empty diff is not skipped", () => {
  assert.deepEqual(plan([".github/workflows/ci.yml"]), { test: true, os: [linux, macos] });
  assert.deepEqual(plan([]), { test: true, os: [linux, macos] });
});

test("every server module that spawns processes selects macOS, and so do its tests", () => {
  for (const file of ["server/chat.ts", "server/auto-review.ts", "server/github.ts", "server/discuss.ts", "server/pr-draft.ts", "server/board.ts", "tests/chat.test.ts", "tests/auto-review.test.ts", "tests/github-pr.test.ts", "tests/github-pr-sync.test.ts", "tests/github-pr-fixture.ts", "tests/discuss.test.ts", "tests/pr-draft.test.ts"]) {
    assert.deepEqual(plan([file]), { test: true, os: [linux, macos] }, file);
  }
});

test("process-tree code and its tests run the focused Windows job, and other changes do not", () => {
  for (const file of ["server/platform.ts", "server/worker.ts", "tests/platform.test.ts", "tests/kill-tree-callers.test.ts", "tests/setup.ts", ".github/workflows/ci.yml", "scripts/ci-changes.mjs"]) {
    assert.equal(windowsTree(["README.md", file]), true, file);
  }
  assert.equal(windowsTree([]), true, "an empty diff");
  for (const file of ["README.md", "src/review.tsx", "server/board.ts", "tests/worker.test.ts"]) assert.equal(windowsTree([file]), false, file);
});

test("fresh-base code and its integration tests run the focused Windows job", () => {
  for (const file of ["server/catch-up.ts", "server/worker.ts", "server/auto-review.ts", "tests/fresh-base.test.ts", "tests/github-pr.test.ts", "tests/github-pr-sync.test.ts", "tests/github-pr-fixture.ts", "tests/setup.ts", ".github/workflows/ci.yml", "scripts/ci-changes.mjs"]) {
    assert.equal(windowsBase(["README.md", file]), true, file);
  }
  assert.equal(windowsBase([]), true, "an empty diff");
  for (const file of ["README.md", "src/review.tsx", "server/board.ts", "tests/platform.test.ts"]) assert.equal(windowsBase([file]), false, file);
});

test("Playwright tests without the -ui suffix select macOS", () => {
  for (const file of ["tests/density.test.ts", "tests/theme.test.ts", "tests/review-navigation.test.ts", "tests/review-notification.test.ts", "tests/lane-status.test.ts"]) {
    assert.deepEqual(plan([file]), { test: true, os: [linux, macos] }, file);
  }
});

test("every test file that imports Playwright selects macOS", () => {
  for (const name of readdirSync(new URL("./", import.meta.url))) {
    if (!name.endsWith(".ts") || name === "ci-changes.test.ts") continue;
    if (!readFileSync(new URL(name, import.meta.url), "utf8").includes('"playwright"')) continue;
    assert.deepEqual(plan([`tests/${name}`]), { test: true, os: [linux, macos] }, name);
  }
});
