#!/usr/bin/env node
// Decides which `test` jobs a pull request needs. `.github/workflows/ci.yml` runs it on the PR's merge commit and
// reads `test`, `os` and `windows_tree` from its output. Pushes to main skip it and run the full matrix.
//
//   node scripts/ci-changes.mjs            compares HEAD with its first parent (the base branch)
//   node scripts/ci-changes.mjs a.md b.ts  classifies the given paths
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Changes that cannot affect what the tests check. docs/openapi.json is generated, and the build fails when it is stale.
const docsOnly = [/\.md$/i, /^docs\/(?!openapi\.json$)/, /^\.github\/ISSUE_TEMPLATE\//];
const testedDocs = ["docs/troubleshooting.md"];

// Code that behaves differently on macOS: platform shims, spawning processes and creating worktrees, and the UI,
// which the tests drive in WebKit only on macOS (tests/setup.ts), with shared/, which the UI bundles. Their tests and the CI setup count too.
// These server modules spawn child processes or handle worktrees; a test file or test helper named after one
// (`chat.test.ts`, `chat-images.test.ts`, `github-pr-fixture.ts`) counts with it.
const processModules = [
  "platform", "auto-review", "board", "chat", "discuss", "github", "index", "integration", "lock", "origin-main",
  "origin", "pr-draft", "shared-cache-env",
  "turbo-summary", "updates", "worker",
];
// Tests that launch Playwright without the `-ui.test.ts` suffix (grep -l playwright tests/*.ts).
const browserTests = [
  "attempt-path", "compline-theme", "density", "lane-status", "repo-appearance", "review-navigation",
  "review-notification", "theme",
];
const macosSensitive = [
  new RegExp(`^server/(${processModules.join("|")})\\.ts$`),
  new RegExp(`^tests/(${processModules.join("|")})(-[\\w-]+)?(\\.test)?\\.ts$`),
  new RegExp(`^tests/(${browserTests.join("|")})\\.test\\.ts$`),
  /^src\//,
  /^shared\//,
  /^public\//,
  /^index\.html$/,
  /^vite\.config\.ts$/,
  /^tests\/[\w-]+-ui\.test\.ts$/,
  /^tests\/setup\.ts$/,
  /^desktop\//,
  /^src-tauri\//,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-changes\.mjs$/,
];

// Code behind Stop and the run timeout ending a run's whole process tree, which Windows does with a job object.
// Changes here run the focused process-tree tests on Windows, where they must pass, apart from the full Windows suite.
const windowsTreePaths = [
  /^server\/(platform|worker)\.ts$/,
  /^tests\/(platform|kill-tree-callers)\.test\.ts$/,
  /^tests\/setup\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-changes\.mjs$/,
];

const linux = "ubuntu-latest";
const macos = "macos-latest";

/**
 * The paths HEAD changed against its first parent. Without rename detection a moved file lists its old path too, so
 * renaming a file a test reads still counts as changing it.
 */
export function changedFiles(cwd = process.cwd()) {
  return execFileSync("git", ["diff", "--no-renames", "--name-only", "HEAD^1", "HEAD"], { cwd, encoding: "utf8" }).split("\n").filter(Boolean);
}

/** Whether `test` runs for these changed paths, and on which runners. */
export function plan(files) {
  // No diff to go on means we can't tell what changed, so test everywhere.
  if (!files.length) return { test: true, os: [linux, macos] };
  if (files.every((file) => docsOnly.some((pattern) => pattern.test(file)) && !testedDocs.includes(file))) return { test: false, os: [] };
  const needsMacos = files.some((file) => macosSensitive.some((pattern) => pattern.test(file)));
  return { test: true, os: needsMacos ? [linux, macos] : [linux] };
}

/** Whether these changed paths need the process-tree tests on Windows. An empty diff counts, as in `plan`. */
export function windowsTree(files) {
  return !files.length || files.some((file) => windowsTreePaths.some((pattern) => pattern.test(file)));
}

// Bringing an attempt up to date starts Git and fake-Pi processes. Run its integration tests on Windows when this
// boundary changes; a fast Linux/macOS pass cannot expose child-process startup time or Git's Windows shell paths.
const windowsBasePaths = [
  /^server\/(auto-review|catch-up|integration|origin-main|platform|worker)\.ts$/,
  /^tests\/(fresh-base|github-pr|github-pr-sync)(\.test)?\.ts$/,
  /^tests\/(github-pr-fixture|setup)\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-changes\.mjs$/,
];

/** Whether these changed paths need the fresh-base integration tests on Windows. An empty diff counts, as in `plan`. */
export function windowsBase(files) {
  return !files.length || files.some((file) => windowsBasePaths.some((pattern) => pattern.test(file)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const given = process.argv.slice(2);
  const files = given.length ? given : changedFiles();
  const result = plan(files);
  console.error(`${files.length} changed file(s): ${result.test ? `test on ${result.os.join(", ")}` : "no tests needed"}`);
  console.log(`test=${result.test}`);
  console.log(`os=${JSON.stringify(result.os)}`);
  console.log(`windows_tree=${windowsTree(files)}`);
  console.log(`windows_base=${windowsBase(files)}`);
}
