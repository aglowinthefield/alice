// `topiary service`: runs this checkout as a background service that starts at login (or boot, with lingering),
// restarts on failure, and checks for updates every 2 minutes. systemd user units on Linux, launchd agents on macOS.
// Settings live in one env file both service managers read, so reinstalling never loses them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ACTIONS = ["install", "uninstall", "start", "stop", "restart", "status", "logs"];
const LABEL = "dev.topiary.server", UPDATE_LABEL = "dev.topiary.update";
const NAMES = { service: "topiary.service", update: "topiary-update.service", timer: "topiary-update.timer", label: LABEL, updateLabel: UPDATE_LABEL, logs: "topiary" };

/**
 * Every path the service uses, from the environment, so tests can point them at a temporary home.
 */
export function servicePaths(env = process.env, platform = process.platform) {
  const home = env.HOME || homedir();
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const node = process.execPath;
  const units = platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(config, "systemd", "user");
  return {
    root, node, npm: join(dirname(node), "npm"),
    envFile: join(config, "topiary", "topiary.env"),
    units, unitFile: join(units, platform === "darwin" ? `${LABEL}.plist` : NAMES.service), names: NAMES,
    logs: join(home, "Library", "Logs", NAMES.logs),
    home,
  };
}

/**
 * The PATH the service runs with. A service manager starts with a bare PATH, so keep the directories that hold node
 * and the tools Topiary runs, as they resolve now. Moving any of them means running install again; doctor says so.
 */
export function servicePath(paths, env = process.env) {
  const found = ["pi", "wt", "gh", "git"].map(bin => env[`TOPIARY_${bin.toUpperCase()}_BIN`] || bin).map(bin => {
    if (bin.includes("/")) return dirname(bin);
    const result = spawnSync("sh", ["-c", 'command -v "$0"', bin], { encoding: "utf8", env });
    return result.status === 0 ? dirname(result.stdout.trim()) : null;
  });
  const dirs = [dirname(paths.node), ...found, join(paths.home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs.filter(Boolean))].join(delimiter);
}

export function envFileText(host) {
  return `# Topiary server settings. The service reads this file when it starts; restart it after a change.
# Every variable is described in docs/reference.md.
TOPIARY_SERVE_UI=1
TOPIARY_HOST=${host}
# TOPIARY_PORT=4317
# Hostnames other than the bind address that may reach the server, comma-separated (for example a tailnet name).
# TOPIARY_ALLOWED_HOSTS=
`;
}

/** systemd user units: the server, and a timer that fetches updates every 2 minutes. */
export function systemdUnits(paths, path) {
  const service = `# Written by topiary service install; it rewrites this file. Put your own changes in topiary.service.d/.
[Unit]
Description=Topiary
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=${paths.root}
Environment=PATH=${path}
EnvironmentFile=-${paths.envFile}
ExecStart=${paths.npm} start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
  const update = `# Written by topiary service install.
[Unit]
Description=Check for Topiary updates

[Service]
Type=oneshot
WorkingDirectory=${paths.root}
Environment=PATH=${path}
EnvironmentFile=-${paths.envFile}
ExecStart=${join(paths.root, "scripts", "update.sh")}
`;
  const timer = `# Written by topiary service install.
[Unit]
Description=Check for Topiary updates every 2 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
`;
  return { "topiary.service": service, "topiary-update.service": update, "topiary-update.timer": timer };
}

const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// launchd has no EnvironmentFile, so a shell loads the env file and then becomes the command.
const withEnv = command => `set -a; [ -f "$0" ] && . "$0"; set +a; exec ${command}`;

function plist(label, paths, path, command, extra) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string><string>${xml(withEnv(command))}</string><string>${xml(paths.envFile)}</string></array>
  <key>WorkingDirectory</key><string>${xml(paths.root)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
${extra}
  <key>StandardOutPath</key><string>${xml(join(paths.logs, `${label === LABEL ? "server" : "update"}.log`))}</string>
  <key>StandardErrorPath</key><string>${xml(join(paths.logs, `${label === LABEL ? "server" : "update"}.log`))}</string>
</dict>
</plist>
`;
}

/** launchd agents: the server, kept alive, and the update check every 2 minutes. */
export function launchdAgents(paths, path) {
  return {
    [`${LABEL}.plist`]: plist(LABEL, paths, path, `"${paths.npm}" start`, "  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>"),
    [`${UPDATE_LABEL}.plist`]: plist(UPDATE_LABEL, paths, path, `"${join(paths.root, "scripts", "update.sh")}"`, "  <key>StartInterval</key><integer>120</integer>"),
  };
}

function exec(bin, args, { inherit = false, allowFail = false } = {}) {
  const result = spawnSync(bin, args, { encoding: "utf8", stdio: inherit ? "inherit" : "pipe" });
  if (result.error) throw new Error(`${bin} could not run: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) throw new Error(`${bin} ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  return result;
}

function writeFiles(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return Object.keys(files).map(name => join(dir, name));
}

function ensureEnvFile(paths, host, log) {
  if (existsSync(paths.envFile)) {
    if (host) log(`Kept ${paths.envFile}; --host applies only when it is created. Edit TOPIARY_HOST there.`);
    else log(`Kept ${paths.envFile}.`);
    return;
  }
  mkdirSync(dirname(paths.envFile), { recursive: true });
  writeFileSync(paths.envFile, envFileText(host || "127.0.0.1"));
  log(`Wrote ${paths.envFile}.`);
}

// The service serves dist/, and later updates build it themselves, so only a fresh checkout needs this.
function buildUi(paths, log) {
  if (existsSync(join(paths.root, "dist", "index.html"))) return;
  log("Building the UI into dist/…");
  const result = spawnSync("npx", ["vite", "build"], { cwd: paths.root, stdio: "inherit" });
  if (result.status !== 0) throw new Error("The UI build failed; fix it, then run install again");
}

const ACTIVE_RUNS = "This stops the server at once and ends any active runs.";
const RESTARTING = "Topiary restarts once agent reviews, chats and pull request work in progress finish; card runs keep going through the restart. The board shows it draining until then.";

/**
 * The data directory of the service running as `pid` (its main process, whose environment the service manager set
 * from the env file when it started), else what the env file says now, else the default under the home directory.
 */
function serviceDataDir(paths, pid) {
  const env = pid ? processEnv(pid) : {};
  if (env.TOPIARY_DATA_DIR || env.HOME) return env.TOPIARY_DATA_DIR || join(env.HOME, ".local", "share", "topiary");
  let set;
  try { set = /^TOPIARY_DATA_DIR=(.*)$/m.exec(readFileSync(paths.envFile, "utf8"))?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2"); } catch { /* No env file. */ }
  return set || join(paths.home, ".local", "share", "topiary");
}

/** TOPIARY_DATA_DIR and HOME from a running process's environment: /proc on Linux, `ps eww` on macOS. */
function processEnv(pid) {
  let text;
  try { text = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").join("\n"); }
  catch { text = (exec("ps", ["eww", "-o", "command=", "-p", String(pid)], { allowFail: true }).stdout ?? "").split(/\s+/).join("\n"); }
  return Object.fromEntries([...text.matchAll(/^(TOPIARY_DATA_DIR|HOME)=(.+)$/gm)].map(match => [match[1], match[2]]));
}

/**
 * The running server's pid, from its data directory's lock, if that process is still a Topiary server. A restart
 * signals it alone: sent to the whole service, SIGUSR2 also reaches npm, whose exit stops the service at once, and
 * every chat's Pi, which it kills.
 */
function serverPid(paths, mainPid) {
  let pid;
  try { pid = Number(/^\s*(\d+)\s*$/.exec(readFileSync(join(serviceDataDir(paths, mainPid), "server.lock"), "utf8"))?.[1]); } catch { return null; }
  if (!pid) return null;
  const args = exec("ps", ["-o", "args=", "-p", String(pid)], { allowFail: true });
  return args.status === 0 && args.stdout.includes("server/index.ts") ? pid : null;
}

/** Drains and restarts the server through SIGUSR2; `fallback` restarts it at once when its process can't be found. */
function restartServer(paths, mainPid, log, fallback) {
  const pid = serverPid(paths, mainPid);
  if (pid) { process.kill(pid, "SIGUSR2"); log(RESTARTING); return; }
  fallback();
  log("Topiary's server process was not found, so it restarted at once: card runs keep going, and reviews, chats and pushes in progress ended.");
}

/**
 * Ends the card runs a stopped server leaves running in their shims. Called once the server is down, so no run can
 * start meanwhile. A `stop-reason` file in a run's directory makes its shim stop Pi; this then waits up to `waitMs` for
 * each shim to record Pi's exit. The next server to start records those runs as stopped.
 */
function endCardRuns(dataDir, log, waitMs = 30_000) {
  const runs = join(dataDir, "runs");
  const pending = ids => ids.filter(id => existsSync(join(runs, id)) && !existsSync(join(runs, id, "exit.json")));
  let ids;
  try { ids = pending(readdirSync(runs)); } catch { return; }
  if (!ids.length) return;
  for (const id of ids) try { writeFileSync(join(runs, id, "stop-reason"), "Topiary service stopped", { flag: "wx" }); } catch { /* Already stopping, or finished. */ }
  log(`Ending ${ids.length} card run${ids.length === 1 ? "" : "s"}…`);
  const end = Date.now() + waitMs;
  while (pending(ids).length && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const left = pending(ids).length;
  if (left) log(`${left} card run${left === 1 ? "" : "s"} had not ended after ${waitMs / 1000} seconds; ${left === 1 ? "it ends" : "they end"} on ${left === 1 ? "its" : "their"} own shortly.`);
}

/** Runs one `topiary service` action. `log` prints one line. */
export function service(action, { host, yes = false, env = process.env, platform = process.platform, log = console.log } = {}) {
  if (platform !== "linux" && platform !== "darwin") throw new Error("topiary service supports Linux (systemd) and macOS (launchd). On Windows, start `npm start` from Task Scheduler at logon; see docs/reference.md.");
  if ((action === "stop" || action === "uninstall") && !yes) throw new Error(`${ACTIVE_RUNS} Repeat with --yes to confirm.`);
  const paths = servicePaths(env, platform);
  return platform === "linux" ? systemd(action, paths, { host, env, log }) : launchd(action, paths, { host, env, log });
}

function systemd(action, paths, { host, env, log }) {
  const ctl = (...args) => exec("systemctl", ["--user", ...args]);
  const { service, update, timer } = paths.names;
  const active = () => exec("systemctl", ["--user", "is-active", "--quiet", service], { allowFail: true }).status === 0;
  const mainPid = () => Number(exec("systemctl", ["--user", "show", service, "-p", "MainPID", "--value"], { allowFail: true }).stdout?.trim()) || null;
  if (action === "install") {
    ensureEnvFile(paths, host, log);
    buildUi(paths, log);
    for (const file of writeFiles(paths.units, systemdUnits(paths, servicePath(paths, env)))) log(`Wrote ${file}.`);
    ctl("daemon-reload");
    ctl("enable", "--now", timer);
    // Restarting a running server here would end its runs, so the new unit waits for the next update or restart.
    if (active()) { ctl("enable", service); log("Topiary is already running; the new unit applies at its next restart (topiary service restart waits for agent reviews, chats and pushes in progress)."); }
    else { ctl("enable", "--now", service); log("Started Topiary."); }
    const linger = exec("loginctl", ["show-user", userInfo().username, "-p", "Linger", "--value"], { allowFail: true });
    if (linger.stdout?.trim() === "no") log("Topiary starts when you log in. To start it at boot and keep it running after logout, run: loginctl enable-linger");
  } else if (action === "uninstall") {
    const dataDir = serviceDataDir(paths, mainPid());
    exec("systemctl", ["--user", "disable", "--now", service, timer], { allowFail: true });
    endCardRuns(dataDir, log);
    for (const name of [service, update, timer]) rmSync(join(paths.units, name), { force: true });
    ctl("daemon-reload");
    log(`Removed the Topiary units. Settings stay in ${paths.envFile}, and data in the data directory.`);
  } else if (action === "start") { ctl("start", service); log("Started Topiary."); }
  else if (action === "stop") {
    const dataDir = serviceDataDir(paths, mainPid());
    ctl("stop", service);
    endCardRuns(dataDir, log);
    log("Stopped Topiary. It starts again at your next login unless you uninstall it.");
  }
  // SIGUSR2 drains: no new runs, wait for reviews, chats and pushes (card runs carry on), then exit, and Restart=always brings it back.
  else if (action === "restart") {
    if (!active()) { ctl("start", service); log("Topiary was not running; started it."); }
    else restartServer(paths, mainPid(), log, () => ctl("restart", service));
  } else if (action === "status") exec("systemctl", ["--user", "status", "--no-pager", service, timer], { inherit: true, allowFail: true });
  else if (action === "logs") exec("journalctl", ["--user", "-u", service, "-n", "200", "--no-pager"], { inherit: true });
}

function launchd(action, paths, { host, env, log }) {
  const { label: serverLabel, updateLabel } = paths.names;
  const domain = `gui/${process.getuid?.() ?? userInfo().uid}`;
  const loaded = label => exec("launchctl", ["print", `${domain}/${label}`], { allowFail: true }).status === 0;
  const mainPid = () => Number(/\bpid = (\d+)/.exec(exec("launchctl", ["print", `${domain}/${serverLabel}`], { allowFail: true }).stdout ?? "")?.[1]) || null;
  const agents = launchdAgents(paths, servicePath(paths, env));
  const plistPath = label => join(paths.units, `${label}.plist`);
  if (action === "install") {
    ensureEnvFile(paths, host, log);
    buildUi(paths, log);
    mkdirSync(paths.logs, { recursive: true });
    for (const file of writeFiles(paths.units, agents)) log(`Wrote ${file}.`);
    exec("launchctl", ["bootout", `${domain}/${updateLabel}`], { allowFail: true });
    exec("launchctl", ["bootstrap", domain, plistPath(updateLabel)]);
    if (loaded(serverLabel)) log("Topiary is already running; the new agent applies at its next restart (topiary service restart waits for agent reviews, chats and pushes in progress).");
    else { exec("launchctl", ["bootstrap", domain, plistPath(serverLabel)]); log("Started Topiary."); }
  } else if (action === "uninstall") {
    const dataDir = serviceDataDir(paths, mainPid());
    for (const label of [serverLabel, updateLabel]) { exec("launchctl", ["bootout", `${domain}/${label}`], { allowFail: true }); rmSync(plistPath(label), { force: true }); }
    endCardRuns(dataDir, log);
    log(`Removed the Topiary agents. Settings stay in ${paths.envFile}, and data in the data directory.`);
  } else if (action === "start") {
    if (loaded(serverLabel)) exec("launchctl", ["kickstart", `${domain}/${serverLabel}`]);
    else exec("launchctl", ["bootstrap", domain, plistPath(serverLabel)]);
    log("Started Topiary.");
  } else if (action === "stop") {
    const dataDir = serviceDataDir(paths, mainPid());
    exec("launchctl", ["bootout", `${domain}/${serverLabel}`]);
    endCardRuns(dataDir, log);
    log("Stopped Topiary. It starts again at your next login unless you uninstall it.");
  }
  // KeepAlive brings the server back after the drain ends.
  else if (action === "restart") restartServer(paths, mainPid(), log, () => exec("launchctl", ["kickstart", "-k", `${domain}/${serverLabel}`]));
  else if (action === "status") {
    for (const label of [serverLabel, updateLabel]) log(`${label}\t${loaded(label) ? "loaded" : "not loaded"}`);
  } else if (action === "logs") {
    const file = join(paths.logs, "server.log");
    if (!existsSync(file)) throw new Error(`No log yet at ${file}`);
    log(readFileSync(file, "utf8").split("\n").slice(-200).join("\n"));
  }
}

/** doctor's row for the service: installed or not, and whether its node and npm still exist. */
export function serviceCheck(env = process.env, platform = process.platform) {
  if (platform !== "linux" && platform !== "darwin") return null;
  const paths = servicePaths(env, platform);
  const file = paths.unitFile;
  if (!existsSync(file)) return { status: "info", name: "service", detail: "not installed; topiary service install keeps the server running and up to date" };
  const text = readFileSync(file, "utf8");
  const npm = platform === "linux" ? /^ExecStart=(\S+) start$/m.exec(text)?.[1] : /exec "([^"]+)" start/.exec(text)?.[1];
  if (npm && !existsSync(npm)) return { status: "fail", name: "service", detail: `${file} runs ${npm}, which no longer exists; run topiary service install again` };
  return { status: "pass", name: "service", detail: file };
}
