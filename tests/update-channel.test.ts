import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Updates, installScript, updateChannel } from "../server/updates.js";

// The release channel: a hosted checkout installs the newest release tag, never a commit on origin/main past it.
// These run the real scripts/update.sh against a fake remote, with npm and npx stubbed so install only fast-forwards.

const skip = { skip: process.platform === "win32" && "the update script and the fake npm are shell scripts" };

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
}

// `repo` is the hosted checkout, `publisher` a clone that pushes commits and tags to their shared origin.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-update-channel-"));
  const repo = join(dir, "repo"), remote = join(dir, "remote.git"), publisher = join(dir, "publisher"), bin = join(dir, "bin");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "npx"), "#!/bin/sh\nmkdir -p dist-next.partial\n", { mode: 0o755 });
  copyFileSync(join(process.cwd(), "scripts", "update.sh"), join(repo, "scripts", "update.sh"));
  writeFileSync(join(repo, ".gitignore"), "dist-next/\n");
  writeFileSync(join(repo, "README.md"), "one\n");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", remote, publisher);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  return {
    repo, publisher,
    commit(subject: string, file: string, text: string) {
      writeFileSync(join(publisher, file), text);
      git(publisher, "add", file);
      git(publisher, "commit", "-qm", subject);
      return git(publisher, "rev-parse", "HEAD");
    },
    tag(name: string) { git(publisher, "tag", "-a", name, "-m", `topiary ${name}`); },
    publish() { git(publisher, "push", "-q", "--tags", "origin", "main"); },
    // The update timer's job.
    fetch() { execFileSync("bash", ["scripts/update.sh"], { cwd: repo, encoding: "utf8" }); },
    close() { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); },
  };
}

const changelog = (...sections: string[]) => `# Changelog\n\n## Unreleased\n\n${sections.join("\n\n")}\n`;

test("a release install never picks up a commit no release tagged", skip, async () => {
  const remote = fixture();
  try {
    const release = (onUi = () => {}) => new Updates(remote.repo, "release", installScript(remote.repo), () => {}, onUi);
    const tagged = remote.commit("Ship the release channel", "CHANGELOG.md", changelog("## 0.3.0 - 2026-12-01\n\n- Ship the release channel"));
    remote.publish();
    remote.fetch();
    const updates = release();
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.releases], [[], []], "no release yet, so origin/main's commits wait");

    remote.tag("v0.3.0");
    const untagged = remote.commit("Untagged work on main", "server.ts", "export {};\n");
    remote.tag("v0.4.0-rc.1");
    remote.publish();
    remote.fetch();
    updates.refresh();
    assert.deepEqual(updates.state.releases, [{ tag: "v0.3.0", notes: "- Ship the release channel" }], "the pre-release on the newer commit is left out");
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Ship the release channel"]);

    let swapped = 0;
    const installing = release(() => swapped++);
    await installing.apply();
    assert.equal(installing.state.error, null);
    assert.equal(git(remote.repo, "rev-parse", "HEAD"), tagged, "main stops at the release tag");
    assert.ok(existsSync(join(remote.repo, "dist-next")), "the install built the UI");
    assert.equal(swapped, 1, "a changelog-only release swaps the UI in without a restart");
    assert.deepEqual([installing.state.commits, installing.state.releases], [[], []], "the untagged commit is not offered");

    remote.fetch();
    await installing.poll(true);
    assert.equal(git(remote.repo, "rev-parse", "HEAD"), tagged, "the timer does not install it either");

    const main = new Updates(remote.repo, "main", installScript(remote.repo), () => {});
    main.refresh();
    assert.deepEqual(main.state.commits.map(commit => commit.subject), ["Untagged work on main"], "the main channel opts in to it");
    assert.deepEqual(main.state.releases, []);
    await main.apply();
    assert.equal(git(remote.repo, "rev-parse", "HEAD"), untagged);
  } finally { remote.close(); }
});

test("pending releases show their notes newest first, as the release workflow publishes them", skip, () => {
  const remote = fixture();
  try {
    const current = readFileSync(join(process.cwd(), "CHANGELOG.md"), "utf8");
    remote.commit("Release v0.2.0", "CHANGELOG.md", current);
    remote.tag("v0.2.0");
    remote.tag("v9.9.0");
    remote.commit("Release v9.10.0", "CHANGELOG.md", current.replace(/^## 0\.2\.0/m, "## 9.10.0 - 2027-01-02\n\n### Runs\n\n- Newer notes\n\n## 0.2.0"));
    remote.tag("v9.10.0");
    remote.publish();
    remote.fetch();
    const updates = new Updates(remote.repo, "release", async () => {}, () => {});
    updates.refresh();
    const notes = execFileSync(process.execPath, ["scripts/release.mjs", "--notes", "0.2.0"], { encoding: "utf8" }).trim();
    assert.deepEqual(updates.state.releases.map(release => release.tag), ["v9.10.0", "v9.9.0", "v0.2.0"], "versions sort by number, not as text");
    assert.equal(updates.state.releases[0].notes, "### Runs\n\n- Newer notes");
    assert.equal(updates.state.releases[1].notes, "", "a release without a changelog section has no notes");
    assert.equal(updates.state.releases[2].notes, notes, "the same notes scripts/release.mjs --notes prints");
  } finally { remote.close(); }
});

test("TOPIARY_UPDATE_CHANNEL follows releases unless it says main", () => {
  assert.equal(updateChannel(undefined), "release");
  assert.equal(updateChannel("main"), "main");
  assert.equal(updateChannel("release"), "release");
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (message: string) => { warnings.push(message); };
  try { assert.equal(updateChannel("mian"), "release"); } finally { console.warn = warn; }
  assert.match(warnings[0], /TOPIARY_UPDATE_CHANNEL=mian/);
});
