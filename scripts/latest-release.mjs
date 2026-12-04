#!/usr/bin/env node
// The release channel follows the latest published GitHub release of this checkout's origin, as GitHub's
// releases/latest API names it. GitHub never names a draft or a pre-release there. Local tags, and tags on origin that
// no published release uses, play no part.
//   node scripts/latest-release.mjs            Records that release: fetches its tag from origin into
//                                              refs/topiary/release (local tags are left alone) and writes its tag,
//                                              commit and published notes to <git dir>/topiary-release.json, which
//                                              server/updates.ts reads. scripts/update.sh runs this on the release channel.
//   node scripts/latest-release.mjs checkout   Records it, then moves main to it. A fresh install runs this before
//                                              npm install, so the first server starts on the release.
// TOPIARY_GITHUB_API replaces https://api.github.com, so tests can stand in a fake GitHub.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fail = (message) => {
  console.error(`latest-release: ${message}`);
  process.exit(1);
};
const ref = "refs/topiary/release";

/** owner/repo of a GitHub remote: https://github.com/o/r(.git), git@github.com:o/r.git or ssh://git@github.com/o/r. */
function githubRepo(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

function hasRef() {
  try {
    git("rev-parse", "--verify", "-q", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

async function record() {
  let url = "";
  try {
    url = git("config", "--get", "remote.origin.url");
  } catch {
    // No origin.
  }
  const repo = githubRepo(url);
  if (!repo) fail(`origin (${url || "not set"}) is not on GitHub, so it has no releases to follow. Set TOPIARY_UPDATE_CHANNEL=main to follow origin/main instead.`);
  const file = git("rev-parse", "--path-format=absolute", "--git-path", "topiary-release.json");
  const previous = existsSync(file) && hasRef() ? JSON.parse(readFileSync(file, "utf8")) : null;
  const api = process.env.TOPIARY_GITHUB_API || "https://api.github.com";
  // A 304 answer to the ETag does not count toward GitHub's 60 requests an hour without a token.
  const response = await fetch(`${api}/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "topiary-update", ...(previous?.etag ? { "If-None-Match": previous.etag } : {}) },
  });
  if (response.status === 304 && previous) return previous;
  if (response.status === 404) {
    rmSync(file, { force: true });
    if (hasRef()) git("update-ref", "-d", ref);
    return null;
  }
  if (!response.ok) fail(`GitHub answered ${response.status} for the latest release of ${repo}: ${(await response.text()).slice(0, 300)}`);
  const release = await response.json();
  const tag = release.tag_name;
  try {
    git("check-ref-format", `refs/tags/${tag}`);
  } catch {
    fail(`GitHub named a tag Git can't use: ${tag}`);
  }
  // The commit the tag on origin points at, whatever a local tag of the same name says.
  git("fetch", "-q", "--no-tags", "origin", `+refs/tags/${tag}:${ref}`);
  const state = {
    tag,
    commit: git("rev-parse", `${ref}^{commit}`),
    notes: typeof release.body === "string" ? release.body.replace(/\r\n/g, "\n").trim() : "",
    etag: response.headers.get("etag"),
  };
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

const command = process.argv[2] ?? "fetch";
if (command !== "fetch" && command !== "checkout") fail("usage: node scripts/latest-release.mjs [fetch|checkout]");
const release = await record();
if (!release) {
  if (command === "checkout") fail("origin has no published release yet. To run main instead, skip this step and set TOPIARY_UPDATE_CHANNEL=main.");
  console.log("No published release.");
  process.exit(0);
}
const short = `${release.tag} (${release.commit.slice(0, 7)})`;
if (command === "fetch") {
  console.log(`Latest release: ${short}.`);
  process.exit(0);
}
if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") fail("check out main first: updates install only on main.");
if (git("rev-list", "--count", "refs/remotes/origin/main..HEAD") !== "0") fail("main has commits origin/main lacks, so moving it to the release would leave them behind.");
git("reset", "-q", "--keep", release.commit);
console.log(`main is at the latest release, ${short}.`);
