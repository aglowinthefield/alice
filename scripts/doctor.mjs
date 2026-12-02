// `topiary doctor`: checks the tools, data directory, server and boards Topiary depends on.
// Local checks describe the machine running the CLI; board repository checks only run when the
// server is on this machine, because a remote server's paths are on its own disk.
import { existsSync } from "node:fs";
import { serverLock, serviceCheck } from "./service.mjs";
import { formatVersion } from "./version.mjs";
import { machineChecks, run } from "../server/doctor.ts";

function lockCheck(env) {
  const lock = serverLock(env);
  if (!lock) return null;
  return !lock.pid ? { status: "warn", name: "server lock", detail: `${lock.path} has no PID; a server may be starting or crashed while starting, so check that no process owns the data directory before removing it` }
    : lock.alive ? { status: "pass", name: "server lock", detail: `held by running PID ${lock.pid}` }
    : { status: "pass", name: "server lock", detail: `stale lock from PID ${lock.pid}; the next server takes it over` };
}

async function boardChecks(board, local, host) {
  // A remote board's path is on the server's disk, so name the host to keep it from reading as a local path.
  const name = `board ${local ? "" : `${host}:`}${board.repo}`;
  if (local) {
    if (!existsSync(board.repo)) return [{ status: "fail", name, detail: "repository path does not exist; edit the board's path" }];
    const head = await run("git", ["-C", board.repo, "rev-parse", "--verify", "HEAD"]);
    if (!head.ok) return [{ status: "fail", name, detail: "not a Git repository with a commit; worktrees start from HEAD" }];
  }
  const problems = [
    board.integrationError && { status: "fail", name, detail: `integration: ${board.integrationError}` },
    board.integrationWarning && { status: "warn", name, detail: `integration: ${board.integrationWarning}` },
    board.autoPickupError && { status: "warn", name, detail: `pickup paused: ${board.autoPickupError}` },
  ].filter(Boolean);
  return problems.length ? problems : [{ status: "pass", name, detail: `${board.integration ?? "local"} integration` }];
}

// Values that can carry credentials print as "set (hidden)": doctor output gets pasted into bug reports.
const SECRET = /TOKEN|SECRET|KEY|PASSWORD|WEBHOOK|ENDPOINT/;

/** The TOPIARY_* variables this CLI sees. A remote server's own environment stays on its machine. */
function envInfo(env) {
  const names = Object.keys(env).filter(name => name.startsWith("TOPIARY_")).sort();
  if (!names.length) return [{ status: "info", name: "env", detail: "no TOPIARY_* variables set" }];
  return names.map(name => ({ status: "info", name: `env ${name}`, detail: SECRET.test(name) ? "set (hidden)" : env[name] }));
}

/** What the server reports about itself: host, run state and the settings that change runs. */
function serverInfo(status, settings) {
  const rows = [];
  if (status) {
    if (status.hostname) rows.push({ name: "server host", detail: status.hostname });
    rows.push({ name: "server runs", detail: `${status.activeRuns ?? 0} active${status.draining ? ", draining for an update" : ""}` });
  }
  if (settings) {
    const models = Object.entries(settings.agentModels ?? {}).map(([role, { model, thinking } = {}]) => `${role} ${model || "default"}${thinking ? ` (${thinking})` : ""}`);
    if (models.length) rows.push({ name: "server models", detail: models.join(", ") });
    rows.push({ name: "server telemetry", detail: !settings.telemetryAvailable ? "no endpoint" : settings.telemetryEnabled ? "on" : "off" });
    rows.push({ name: "server webhook", detail: settings.webhookUrl ? `${settings.webhookFormat ?? "json"} webhook set` : "no webhook" });
  }
  return rows.map(row => ({ status: "info", ...row }));
}

// Each warning and failure links its section of docs/troubleshooting.md, whose headings are the check names.
const TROUBLESHOOTING = "https://github.com/aglowinthefield/topiary/blob/main/docs/troubleshooting.md";

// A new warning or failure must register a section before the CLI can emit its help link.
export const troubleshootingChecks = Object.freeze([
  "topiary server", "server", "node", "git", "git identity", "pi", "pi models", "worktrunk", "gh", "data dir", "server lock", "service", "board",
]);

/** The troubleshooting anchor for a check: its name, with every board check sharing `board`. */
export function troubleshootingAnchor(name) {
  const key = name.startsWith("board ") ? "board" : name;
  if (!troubleshootingChecks.includes(key)) throw new Error(`No troubleshooting section registered for ${key}`);
  return key.replaceAll(" ", "-");
}

const withHelp = check => check.status === "fail" || check.status === "warn" ? { ...check, help: `${TROUBLESHOOTING}#${troubleshootingAnchor(check.name)}` } : check;

/** Runs every check. `fetchBoards` resolves to the server's boards or throws when it is unreachable. */
export async function doctor({ env = process.env, origin, local, fetchBoards, fetchStatus, fetchSettings, cliVersion, cliPath }) {
  let boards = null, serverCheck;
  try {
    boards = await fetchBoards();
    serverCheck = { status: "pass", name: "server", detail: `${origin.origin} (${local ? "local" : "remote"}, ${boards.length} board${boards.length === 1 ? "" : "s"})` };
  } catch (error) {
    serverCheck = { status: "fail", name: "server", detail: `${error instanceof Error ? error.message : error}; ${local ? "start it with topiary service install, npm start or npm run dev" : "check that the server is up and TOPIARY_URL is right"}` };
  }
  // Tools, the data directory and repository paths belong to the machine the server runs on.
  const machine = local ? [...await machineChecks(env, boards), lockCheck(env), serviceCheck(env)].filter(Boolean) : [];
  // The versions come first. A remote server can run a different version than this CLI, so print both.
  const versions = [];
  if (cliVersion) versions.push({ status: "pass", name: "topiary", detail: formatVersion(cliVersion) });
  const status = boards && fetchStatus ? await fetchStatus().catch(() => null) : null;
  if (!local && fetchStatus) versions.push(status ? { status: "pass", name: "topiary server", detail: formatVersion(status) } : { status: "warn", name: "topiary server", detail: "version unavailable" });
  const settings = boards && fetchSettings ? await fetchSettings().catch(() => null) : null;
  // Diagnostics come last as INFO rows: they never pass or fail, and the summary line ignores them.
  const info = [...(cliPath ? [{ status: "info", name: "cli path", detail: cliPath }] : []), ...envInfo(env), ...serverInfo(status, settings)];
  // The server line goes right after the versions so the instance being checked is the first thing read.
  const boardRows = (await Promise.all((boards ?? []).map(board => boardChecks(board, local, origin.hostname)))).flat();
  return [...versions, serverCheck, ...machine, ...boardRows, ...info].map(withHelp);
}

// A tab or line break in a name or detail (a multiline Git or GitHub error) would split one check across records.
const field = text => String(text).replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");

/**
 * The text lines for `checks`: one tab-separated record of status, name and detail per check. The detail ends with the
 * check's fix, then a warning's or failure's link. On a terminal the link goes on its own line under the record instead.
 */
export function report(checks, { terminal = false } = {}) {
  const label = { pass: "PASS", warn: "WARN", fail: "FAIL", info: "INFO" };
  const count = status => checks.filter(check => check.status === status).length;
  return [
    ...checks.flatMap(check => {
      const row = `${label[check.status]}\t${field(check.name)}\t${field(`${check.detail}${check.fix ? `; fix: ${check.fix}` : ""}`)}`;
      if (!check.help) return [row];
      return terminal ? [row, `\t\thelp: ${check.help}`] : [`${row}; help: ${check.help}`];
    }),
    `${count("pass")} passed, ${count("warn")} warnings, ${count("fail")} failed`,
  ];
}
