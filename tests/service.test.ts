import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const service = await import(new URL("../scripts/service.mjs", import.meta.url).href);

/** A temporary home with fake systemctl, loginctl and journalctl that log their arguments. */
/** `systemctl` runs `extra` (sh `case` arms on its arguments) before logging and answering. */
function home(active: boolean, extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-service-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.log");
  for (const name of ["systemctl", "loginctl", "journalctl", "npx"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${name === "systemctl" && extra ? `case "$*" in ${extra} esac\n` : ""}echo "${name} $*" >> "${log}"\ncase "$*" in *is-active*) exit ${active ? 0 : 3};; *Linger*) echo no;; esac\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "service", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), PATH: `${bin}${delimiter}${process.env.PATH}` },
  });
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { dir, run, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("service install writes the units and env file, starts a stopped server, and keeps an existing env file", { skip: process.platform !== "linux" }, () => {
  const h = home(false);
  try {
    const first = h.run("install", "--host", "100.64.0.10");
    assert.equal(first.status, 0, first.stderr);
    const units = join(h.dir, "config", "systemd", "user");
    const unit = readFileSync(join(units, "topiary.service"), "utf8");
    assert.match(unit, new RegExp(`^ExecStart=${join(process.execPath, "..", "npm").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} start$`, "m"));
    assert.match(unit, /^EnvironmentFile=-.*\/config\/topiary\/topiary\.env$/m);
    assert.match(unit, /^Restart=always$/m);
    assert.doesNotMatch(unit, /KillMode/, "default control-group cleanup stays");
    assert.ok(existsSync(join(units, "topiary-update.timer")));
    const envFile = join(h.dir, "config", "topiary", "topiary.env");
    assert.match(readFileSync(envFile, "utf8"), /^TOPIARY_HOST=100\.64\.0\.10$/m);
    assert.deepEqual(h.calls().filter(line => line.startsWith("systemctl")), [
      "systemctl --user daemon-reload",
      "systemctl --user enable --now topiary-update.timer",
      "systemctl --user is-active --quiet topiary.service",
      "systemctl --user enable --now topiary.service",
    ]);
    assert.match(first.stdout, /loginctl enable-linger/);

    writeFileSync(envFile, "TOPIARY_HOST=10.0.0.1\n");
    const again = h.run("install", "--host", "127.0.0.1");
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(envFile, "utf8"), "TOPIARY_HOST=10.0.0.1\n");
    assert.match(again.stdout, /Kept .*topiary\.env; --host applies only when it is created/);
  } finally { h.cleanup(); }
});

/** A process that looks like the server in `ps` and writes `flag` when it gets SIGUSR2. */
async function fakeServer(flag: string) {
  const child = spawn(process.execPath, ["-e", `process.on("SIGUSR2", () => { require("node:fs").writeFileSync(${JSON.stringify(flag)}, ""); process.exit(0); }); setInterval(() => {}, 1000); require("node:fs").writeFileSync(${JSON.stringify(`${flag}.ready`)}, "");`, "server/index.ts"], { stdio: "ignore" });
  const end = Date.now() + 10_000;
  while (!existsSync(`${flag}.ready`) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  return child;
}
const waitForFile = async (path: string) => {
  const end = Date.now() + 10_000;
  while (!existsSync(path) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  return existsSync(path);
};

test("service install and restart never end the runs of a running server; restart signals the server process alone", { skip: process.platform !== "linux" }, async () => {
  const h = home(true);
  const flag = join(h.dir, "usr2");
  const server = await fakeServer(flag);
  try {
    assert.equal(h.run("install").status, 0);
    const calls = h.calls();
    assert.ok(calls.includes("systemctl --user enable topiary.service"));
    assert.ok(!calls.some(line => /restart|enable --now topiary\.service/.test(line)));
    // The server's lock in its data directory names its pid; SIGUSR2 to the whole unit would also kill npm and chats.
    const data = join(h.dir, ".local", "share", "topiary");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "server.lock"), `${server.pid}\n`);
    const restart = h.run("restart");
    assert.equal(restart.status, 0, restart.stderr);
    assert.ok(await waitForFile(flag), "the server got SIGUSR2");
    assert.ok(!h.calls().some(line => /kill|restart/.test(line)), h.calls().join("\n"));
    // Without a live server process behind the lock, systemd restarts the unit at once.
    const fallback = h.run("restart");
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(h.calls().at(-1), "systemctl --user restart topiary.service");
    assert.match(fallback.stdout, /restarted at once/);
  } finally { server.kill(); h.cleanup(); }
});

for (const action of ["stop", "uninstall"]) test(`service ${action} stops the server, then ends the card runs it left, in the running service's data directory`, { skip: process.platform !== "linux" }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "topiary-service-runs-"));
  // The running service's data directory, from its main process's environment; the env file was edited since.
  const data = join(scratch, "data"), runs = join(data, "runs"), standIn = join(scratch, "shim.cjs");
  mkdirSync(join(runs, "live"), { recursive: true }); mkdirSync(join(runs, "done"));
  writeFileSync(join(runs, "done", "exit.json"), "{}");
  // A shim stand-in that records Pi's exit once told to stop, as server/pi-shim.mjs does.
  writeFileSync(standIn, `const fs = require("node:fs"), dir = process.argv[2]; setInterval(() => { if (fs.existsSync(dir + "/stop-reason")) { fs.writeFileSync(dir + "/exit.json", "{}"); process.exit(0); } }, 50);`);
  const main = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, TOPIARY_DATA_DIR: data } });
  const live = spawn(process.execPath, [standIn, join(runs, "live")], { stdio: "ignore" });
  // A run that starts just before the server stops is still ended: runs are collected only once it is down.
  const h = home(true, `*MainPID*) echo ${main.pid}; exit 0;; *"stop topiary.service"*|*"--now topiary.service"*) mkdir -p '${join(runs, "late")}'; '${process.execPath}' '${standIn}' '${join(runs, "late")}' >/dev/null 2>&1 & ;;`);
  try {
    assert.equal(h.run("install").status, 0);
    writeFileSync(join(h.dir, "config", "topiary", "topiary.env"), `TOPIARY_DATA_DIR="${join(scratch, "elsewhere")}"\n`);
    const result = h.run(action, "--yes");
    assert.equal(result.status, 0, result.stderr);
    for (const run of ["live", "late"]) {
      assert.equal(readFileSync(join(runs, run, "stop-reason"), "utf8"), "Topiary service stopped", run);
      assert.ok(existsSync(join(runs, run, "exit.json")), `the command waited for ${run} to end`);
    }
    assert.ok(!existsSync(join(runs, "done", "stop-reason")), "a run that already ended is left alone");
    assert.match(result.stdout, /Ending 2 card runs/);
  } finally { main.kill(); live.kill(); h.cleanup(); rmSync(scratch, { recursive: true, force: true }); }
});

test("service stop and uninstall need --yes; uninstall keeps the env file", { skip: process.platform !== "linux" }, () => {
  const h = home(true);
  try {
    assert.equal(h.run("install").status, 0);
    const refused = h.run("uninstall");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /ends any active runs\. Repeat with --yes/);
    assert.equal(h.run("uninstall", "--yes").status, 0);
    assert.ok(!existsSync(join(h.dir, "config", "systemd", "user", "topiary.service")));
    assert.ok(existsSync(join(h.dir, "config", "topiary", "topiary.env")));
  } finally { h.cleanup(); }
});

test("launchd agents load the env file through a shell and keep the server alive", () => {
  const paths = { root: "/opt/topiary", node: "/n/bin/node", npm: "/n/bin/npm", envFile: "/h/.config/topiary/topiary.env", units: "/h/Library/LaunchAgents", logs: "/h/Library/Logs/topiary", home: "/h" };
  const agents = service.launchdAgents(paths, "/n/bin:/usr/bin");
  const server = agents["dev.topiary.server.plist"];
  assert.match(server, /<string>set -a; \[ -f "\$0" \] &amp;&amp; \. "\$0"; set \+a; exec "\/n\/bin\/npm" start<\/string><string>\/h\/\.config\/topiary\/topiary\.env<\/string>/);
  assert.match(server, /<key>KeepAlive<\/key><true\/>/);
  assert.match(agents["dev.topiary.update.plist"], /<key>StartInterval<\/key><integer>120<\/integer>/);
});

test("doctor's service check fails when the unit's npm is gone", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-service-"));
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config") };
    assert.equal(service.serviceCheck(env, "linux").status, "info");
    const units = join(dir, "config", "systemd", "user");
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, "topiary.service"), "[Service]\nExecStart=/gone/npm start\n");
    assert.match(service.serviceCheck(env, "linux").detail, /\/gone\/npm, which no longer exists; run topiary service install again/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
