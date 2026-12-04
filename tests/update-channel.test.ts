import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { Updates, installScript, updateChannel } from "../server/updates.js";

// The release channel: a hosted checkout installs origin's latest published GitHub release, never a commit past it.
// These run the real scripts/update.sh and scripts/latest-release.mjs against a fake remote and a fake GitHub API,
// with npm and npx stubbed so an install only fast-forwards. The scripts run asynchronously, since the fake GitHub
// answers from this process.

const skip = { skip: process.platform === "win32" && "the update script and the fake npm are shell scripts" };
const run = promisify(execFile);
const origin = "https://github.com/acme/topiary.git";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
}

/** GitHub's releases/latest for acme/topiary: 404 until something is published, then the release with an ETag. */
async function fakeGitHub() {
  let latest: { tag_name: string; body: string } | null = null;
  const conditional: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    if (req.url !== "/repos/acme/topiary/releases/latest" || !latest) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"message":"Not Found"}');
      return;
    }
    const etag = `"${Buffer.from(JSON.stringify(latest)).toString("base64url")}"`;
    conditional.push(req.headers["if-none-match"]);
    if (req.headers["if-none-match"] === etag) { res.writeHead(304).end(); return; }
    res.writeHead(200, { "content-type": "application/json", etag }).end(JSON.stringify({ ...latest, draft: false, prerelease: false }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    conditional,
    publish(tag: string, body: string) { latest = { tag_name: tag, body }; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** Points a clone's origin at the GitHub URL while Git still reaches the local bare repository. */
function useGitHubOrigin(repo: string, remote: string) {
  git(repo, "remote", "set-url", "origin", origin);
  git(repo, "config", `url.${remote}.insteadOf`, origin);
}

// `repo` is the hosted checkout, `publisher` a clone that pushes commits and tags to their shared origin.
async function fixture() {
  const github = await fakeGitHub();
  const dir = mkdtempSync(join(tmpdir(), "topiary-update-channel-"));
  const repo = join(dir, "repo"), remote = join(dir, "remote.git"), publisher = join(dir, "publisher"), bin = join(dir, "bin");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), '#!/bin/sh\nexit "${FAKE_NPM_EXIT:-0}"\n', { mode: 0o755 });
  writeFileSync(join(bin, "npx"), "#!/bin/sh\nmkdir -p dist-next.partial\n", { mode: 0o755 });
  for (const script of ["update.sh", "latest-release.mjs"]) copyFileSync(join(process.cwd(), "scripts", script), join(repo, "scripts", script));
  writeFileSync(join(repo, ".gitignore"), "dist-next/\n");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  useGitHubOrigin(repo, remote);
  git(dir, "clone", "-q", remote, publisher);
  const saved = { PATH: process.env.PATH, TOPIARY_GITHUB_API: process.env.TOPIARY_GITHUB_API, TOPIARY_UPDATE_CHANNEL: process.env.TOPIARY_UPDATE_CHANNEL, FAKE_NPM_EXIT: process.env.FAKE_NPM_EXIT };
  process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
  process.env.TOPIARY_GITHUB_API = github.url;
  delete process.env.TOPIARY_UPDATE_CHANNEL;
  return {
    dir, repo, remote, github,
    commit(subject: string, file: string, text = `${subject}\n`) {
      mkdirSync(dirname(join(publisher, file)), { recursive: true });
      writeFileSync(join(publisher, file), text);
      git(publisher, "add", file);
      git(publisher, "commit", "-qm", subject);
      return git(publisher, "rev-parse", "HEAD");
    },
    tag(name: string) { git(publisher, "tag", "-a", name, "-m", `topiary ${name}`); },
    push() { git(publisher, "push", "-q", "--tags", "origin", "main"); },
    // The update timer's job.
    async fetch() { return (await run("bash", ["scripts/update.sh"], { cwd: repo, encoding: "utf8" })).stdout.trim(); },
    release: (onUi = () => {}) => new Updates(repo, "release", installScript(repo), () => {}, onUi),
    async close() {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await github.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const notes = "### Updates\n\n- Ship the release channel";

test("a release install takes the latest published release, never an untagged commit, a local tag or an unpublished one", skip, async () => {
  const fx = await fixture();
  try {
    const initial = git(fx.repo, "rev-parse", "HEAD");
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.commit("Untagged work on main", "server/worker.ts");
    fx.tag("v1.0.0");
    fx.push();
    // A higher tag only this checkout has, and a local v0.3.0 on another commit than origin's.
    git(fx.repo, "fetch", "-q", "--no-tags", "origin", "main");
    git(fx.repo, "tag", "v9.0.0", "refs/remotes/origin/main");
    git(fx.repo, "tag", "v0.3.0", initial);

    assert.equal(await fx.fetch(), "No published release.");
    const updates = fx.release();
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "tags alone are not releases");

    fx.github.publish("v0.3.0", notes);
    assert.match(await fx.fetch(), /^Latest release: v0\.3\.0/);
    updates.refresh();
    assert.deepEqual(updates.state.release, { tag: "v0.3.0", notes }, "the published release, not the higher v1.0.0 or v9.0.0 tags");
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Ship the release channel"]);
    assert.equal(git(fx.repo, "rev-parse", "v0.3.0^{commit}"), initial, "local tags are left alone");
    assert.equal(git(fx.repo, "rev-parse", "v9.0.0^{commit}"), git(fx.repo, "rev-parse", "refs/remotes/origin/main"));

    let swapped = 0;
    const installing = fx.release(() => swapped++);
    await installing.apply();
    assert.equal(installing.state.error, null);
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "main moves to origin's v0.3.0, not the local one");
    assert.ok(existsSync(join(fx.repo, "dist-next")), "the install built the UI");
    assert.equal(swapped, 1);
    assert.deepEqual([installing.state.commits, installing.state.release], [[], null]);

    await fx.fetch();
    assert.ok(fx.github.conditional.at(-1), "the next check asks only for changes");
    await installing.poll(true);
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "the timer installs nothing past the release");

    const main = new Updates(fx.repo, "main", installScript(fx.repo), () => {});
    main.refresh();
    assert.deepEqual(main.state.commits.map(commit => commit.subject), ["Untagged work on main"], "the main channel opts in to it");
    assert.equal(main.state.release, null);
  } finally { await fx.close(); }
});

test("a fresh install moves main to the latest published release before npm install", skip, async () => {
  const fx = await fixture();
  try {
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    const tip = fx.commit("Untagged work on main", "server/worker.ts");
    fx.push();
    const fresh = join(fx.dir, "fresh");
    git(fx.dir, "clone", "-q", fx.remote, fresh);
    useGitHubOrigin(fresh, fx.remote);
    const checkout = () => run(process.execPath, ["scripts/latest-release.mjs", "checkout"], { cwd: fresh, encoding: "utf8" });

    await assert.rejects(checkout(), /no published release yet/);
    assert.equal(git(fresh, "rev-parse", "HEAD"), tip, "nothing moves without a release");

    fx.github.publish("v0.3.0", notes);
    assert.match((await checkout()).stdout, /main is at the latest release, v0\.3\.0/);
    assert.equal(git(fresh, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(fresh, "rev-parse", "HEAD"), released);
    assert.equal(existsSync(join(fresh, "server", "worker.ts")), false, "the untagged commit's files are not checked out");
    const updates = new Updates(fresh, "release", async () => {}, () => {});
    updates.refresh();
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "the first server starts up to date");
  } finally { await fx.close(); }
});

test("an older release main already contains doesn't make a UI-only local merge wait for a restart", skip, async () => {
  const fx = await fixture();
  try {
    fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.commit("Untagged server change", "server/worker.ts");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    // The checkout ran main before switching to releases, so it is past the release.
    git(fx.repo, "pull", "-q", "--ff-only", "origin", "main");
    await fx.fetch();
    let swapped = 0, restarted = 0;
    const updates = new Updates(fx.repo, "release", installScript(fx.repo), () => restarted++, () => swapped++);
    writeFileSync(join(fx.repo, "src", "style.css"), "body { color: red }\n");
    git(fx.repo, "commit", "-qam", "Topiary card: Restyle");
    updates.refresh();
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Topiary card: Restyle"]);
    assert.equal(updates.state.release, null);
    assert.equal(updates.state.restart, false, "the install builds main as it is, which changes only the UI");
    await updates.poll(false);
    assert.deepEqual({ swapped, restarted }, { swapped: 1, restarted: 0 }, "installed while runs are active");
  } finally { await fx.close(); }
});

test("a build that fails after the fast-forward keeps the release and its notes pending", skip, async () => {
  const fx = await fixture();
  try {
    const released = fx.commit("Ship the release channel", "src/style.css");
    fx.tag("v0.3.0");
    fx.push();
    fx.github.publish("v0.3.0", notes);
    await fx.fetch();
    let swapped = 0;
    const updates = fx.release(() => swapped++);
    process.env.FAKE_NPM_EXIT = "1";
    await updates.apply();
    assert.ok(updates.state.error !== null, "npm install failed");
    assert.equal(git(fx.repo, "rev-parse", "HEAD"), released, "after main fast-forwarded");
    updates.refresh(); // the timer's next check
    assert.deepEqual(updates.state.release, { tag: "v0.3.0", notes }, "the notes stay up for the retry");
    assert.deepEqual(updates.state.commits.map(commit => commit.subject), ["Ship the release channel"]);

    process.env.FAKE_NPM_EXIT = "0";
    await updates.apply();
    assert.equal(updates.state.error, null);
    assert.equal(swapped, 1);
    assert.deepEqual([updates.state.commits, updates.state.release], [[], null], "pending until the new build is active");
  } finally { await fx.close(); }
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
