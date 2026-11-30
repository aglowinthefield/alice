#!/usr/bin/env node
// The topiary plugin's toggle action: closes the running view this Herdr session opened, otherwise opens it as a split
// to the right of the focused pane and narrows it to the 40 columns `topiary running` is laid out for.
//
// Named sessions share the plugin's state directory and number their panes alike, so the saved pane ID is kept per
// session, keyed by its socket, and only this action writes it. An ID gone stale (the view was quit with Ctrl-C, or
// Herdr restarted) fails to close, since Herdr closes only plugin panes, and a new view opens instead.
//
// Two toggles at once (a double-pressed key) take turns on a per-session lock file, so the second closes the view the
// first opened instead of opening another whose ID the first would overwrite. A lock whose holder died is taken over.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const herdr = (...args) => execFileSync(process.env.HERDR_BIN_PATH || "herdr", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const dir = process.env.HERDR_PLUGIN_STATE_DIR;
if (!dir) {
  console.error("Run this through Herdr: herdr plugin action invoke toggle --plugin topiary");
  process.exit(2);
}
const session = createHash("sha256").update(process.env.HERDR_SOCKET_PATH ?? "").digest("hex").slice(0, 16);
const state = join(dir, `pane-${session}`), lock = `${state}.lock`;
mkdirSync(dir, { recursive: true });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let said = false, deadline = Date.now() + 10_000; ;) {
  try {
    const fd = openSync(lock, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    break;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let holder = 0;
    try { holder = Number(readFileSync(lock, "utf8")); } catch { continue; /* released meanwhile */ }
    if (holder && !alive(holder)) { rmSync(lock, { force: true }); continue; }
    if (Date.now() > deadline) { console.error(`Another toggle (pid ${holder || "?"}) has held ${lock} for 10 seconds; try again.`); process.exit(1); }
    if (!said) { console.error("Waiting for another toggle to finish"); said = true; }
    Atomics.wait(pause, 0, 0, 50);
  }
}
process.on("exit", () => rmSync(lock, { force: true }));
let open = "";
try { open = readFileSync(state, "utf8").trim(); } catch { /* not open */ }
rmSync(state, { force: true });
if (open) {
  try { herdr("plugin", "pane", "close", open); process.exit(0); }
  catch { /* Stale: open a new view. */ }
}
const id = JSON.parse(herdr("plugin", "pane", "open", "--plugin", "topiary", "--entrypoint", "running", "--placement", "split", "--direction", "right", "--no-focus"))
  .result.plugin_pane.pane.pane_id;
writeFileSync(state, `${id}\n`);
const width = JSON.parse(herdr("pane", "layout", "--pane", id)).result.layout.panes.find(pane => pane.pane_id === id)?.rect.width ?? 0;
// Herdr splits the focused pane in half, so the split is twice the new pane's width; --amount moves its ratio.
if (width > 40) herdr("pane", "resize", "--pane", id, "--direction", "right", "--amount", String((width - 40) / (2 * width)));
