import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs script without types
import { doctor, report, troubleshootingAnchor, troubleshootingChecks } from "../scripts/doctor.mjs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const page = "https://github.com/aglowinthefield/topiary/blob/main/docs/troubleshooting.md";
const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));

/**
 * The anchors GitHub renders for a page's headings: lower case, punctuation other than hyphens and underscores
 * dropped, spaces as hyphens. A `#` line inside a fenced block is an example, not a heading, so it makes no anchor.
 * A fence closes only on a line of the same character, at least as long as the opening, with nothing after it.
 */
function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  let fence: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    // A backtick fence's info string can't contain a backtick, so such a line opens nothing.
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) { fence = { char: marker[1][0], length: marker[1].length }; continue; }
    const heading = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) found.add(heading[1].toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-"));
  }
  return found;
}
const sections = anchors(read("../docs/troubleshooting.md"));

test("every failure or warning doctor can link has a troubleshooting section", () => {
  for (const name of troubleshootingChecks) assert.ok(sections.has(troubleshootingAnchor(name)), `no section for the "${name}" check`);
});

test("a heading inside a fenced example makes no anchor", () => {
  assert.deepEqual([...anchors("# Page\n\n```\n## `pi`\n```\n\n~~~md\n## server\n~~~\n\n## `gh`\n")], ["page", "gh"]);
  // A shorter fence, or a closing line with text after it, doesn't end a four-backtick block.
  assert.deepEqual([...anchors("# Page\n\n````md\n```\n## `pi`\n```` not a close\n## server\n````\n\n## `gh`\n")], ["page", "gh"]);
  assert.deepEqual([...anchors("```\n## `pi`\n~~~\n## server\n```\n## `gh` ##\n")], ["gh"], "a tilde line doesn't close a backtick fence");
});

test("doctor links each failure and warning to its troubleshooting section, and nothing else", async () => {
  const down = await doctor({ env: {}, origin: new URL("http://topiary.example:4317"), local: false, fetchBoards: async () => { throw new Error("Cannot reach Topiary"); } });
  const up = await doctor({
    env: {}, origin: new URL("http://topiary.example:4317"), local: false,
    fetchBoards: async () => [
      { repo: "/srv/app", integration: "github-pr", integrationError: "gh auth status failed", integrationWarning: "", autoPickupError: "Could not start a card" },
      { repo: "/srv/ok", integration: "local", integrationError: "", integrationWarning: "", autoPickupError: "" },
    ],
    fetchStatus: async () => { throw new Error("no /api/status"); },
  });
  const checks = [...down, ...up];
  const flagged = checks.filter((check: { status: string }) => check.status === "fail" || check.status === "warn");
  assert.deepEqual(flagged.map((check: { name: string; help: string }) => [check.name, check.help]), [
    ["server", `${page}#server`],
    ["topiary server", `${page}#topiary-server`],
    ["board topiary.example:/srv/app", `${page}#board`],
    ["board topiary.example:/srv/app", `${page}#board`],
  ]);
  for (const check of flagged) assert.ok(sections.has(check.help.split("#")[1]), check.help);
  assert.ok(checks.every((check: { status: string; help?: string }) => (check.status === "fail" || check.status === "warn") === Boolean(check.help)), "passing and INFO rows carry no link");

  // Piped: one tab-separated record per check, the link ending its detail.
  const piped: string[] = report(up);
  assert.equal(piped.length, up.length + 1, "one line per check plus the count");
  assert.ok(piped.slice(0, -1).every(line => /^(PASS|WARN|FAIL|INFO)\t[^\t]+\t[^\t]*$/.test(line)), piped.join("\n"));
  assert.equal(piped.find(line => line.startsWith("FAIL\t")), `FAIL\tboard topiary.example:/srv/app\tintegration: gh auth status failed; help: ${page}#board`);
  assert.equal(piped.at(-1), "2 passed, 2 warnings, 1 failed");

  // A multiline error, as GitHub and Git print them, stays one record with the link at its end.
  const multiline = await doctor({ env: {}, origin: new URL("http://topiary.example:4317"), local: false, fetchBoards: async () => [{ repo: "/srv/app", integration: "github-pr", integrationError: "fetch failed:\nfatal: could not read\tUsername", integrationWarning: "", autoPickupError: "" }] });
  assert.deepEqual(report(multiline).filter((line: string) => line.startsWith("FAIL")), [`FAIL\tboard topiary.example:/srv/app\tintegration: fetch failed:\\nfatal: could not read\\tUsername; help: ${page}#board`]);
  assert.equal(multiline.find((check: { status: string }) => check.status === "fail").detail, "integration: fetch failed:\nfatal: could not read\tUsername", "the JSON detail keeps the original text");

  // On a terminal the link goes on its own line under the row, which the layout indents under the detail.
  const terminal: string[] = report(up, { terminal: true });
  const board = terminal.findIndex(line => line.startsWith("FAIL\tboard topiary.example:/srv/app\t"));
  assert.equal(terminal[board], "FAIL\tboard topiary.example:/srv/app\tintegration: gh auth status failed");
  assert.equal(terminal[board + 1], `\t\thelp: ${page}#board`);
  assert.equal(terminal.at(-1), "2 passed, 2 warnings, 1 failed", "link lines stay out of the count");
});

/** Runs `topiary doctor` against an unreachable server with stdout piped, and returns its output. */
async function pipedDoctor(env: Record<string, string>, ...args: string[]): Promise<string> {
  const child = spawn(process.execPath, [cli, "doctor", ...args], { env: { ...process.env, TOPIARY_URL: "http://127.0.0.1:1", TOPIARY_PI_BIN: "topiary-no-such-pi", TOPIARY_GH_BIN: "topiary-no-such-gh", TOPIARY_WT_BIN: "topiary-no-such-wt", ...env } });
  let stdout = "";
  for await (const chunk of child.stdout) stdout += chunk;
  await new Promise(resolve => child.once("close", resolve));
  return stdout;
}

for (const [label, env] of [["plain", {}], ["with FORCE_COLOR=1", { FORCE_COLOR: "1" }]] as const) {
  test(`piped doctor output keeps one record per check, with every warning and failure linked (${label})`, async () => {
    const stdout = await pipedDoctor(env);
    const lines = stdout.trimEnd().split("\n");
    const records = lines.slice(0, -1);
    assert.match(lines.at(-1)!, /^\d+ passed, \d+ warnings, \d+ failed$/);
    assert.ok(records.every(line => /^(PASS|WARN|FAIL|INFO)\t[^\t]+\t[^\t]*$/.test(line)), `a line that isn't one record:\n${stdout}`);
    for (const line of records.filter(line => /^(WARN|FAIL)\t/.test(line))) {
      const [, name] = line.split("\t");
      assert.ok(line.endsWith(`; help: ${page}#${troubleshootingAnchor(name)}`), line);
    }
    assert.ok(records.some(line => line.startsWith("FAIL\tserver\t") && line.endsWith(`help: ${page}#server`)), "the unreachable server fails with its link");
  });
}

test("doctor --json keeps the link as its own help field", async t => {
  const home = mkdtempSync(join(tmpdir(), "topiary-doctor-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, ".config");
  const mac = process.platform === "darwin";
  if (mac || process.platform === "linux") {
    const units = mac ? join(home, "Library", "LaunchAgents") : join(config, "systemd", "user");
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, mac ? "dev.topiary.server.plist" : "topiary.service"), mac ? '<string>exec "/gone/npm" start</string>' : "ExecStart=/gone/npm start\n");
  }
  const checks = JSON.parse(await pipedDoctor({ HOME: home, XDG_CONFIG_HOME: config, TOPIARY_DATA_DIR: home }, "--json"));
  if (mac || process.platform === "linux") {
    const service = checks.find((check: { name: string }) => check.name === "service");
    assert.equal(service.status, "fail");
    assert.equal(service.help, `${page}#service`);
    assert.ok(sections.has(new URL(service.help).hash.slice(1)), service.help);
  }
  const server = checks.find((check: { name: string }) => check.name === "server");
  assert.equal(server.status, "fail");
  assert.equal(server.help, `${page}#server`);
  assert.ok(!server.detail.includes("help:"), "the detail stays as the check wrote it");
});
