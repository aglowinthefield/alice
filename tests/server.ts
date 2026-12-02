import { spawn } from "node:child_process";

/**
 * Starts `server/index.ts` and resolves once the server sends its `listening` message over IPC. `env` is added to the
 * test's environment; without `TOPIARY_PORT` the server binds a free port, named in `port`. The channel also lets a
 * test play the dev supervisor with `child.send`. `output()` is everything the server printed so far.
 *
 * There is no deadline: a slow start on a loaded runner just takes longer, a server that exits first fails the test at
 * once with its output, and one that hangs fails on the test runner's own timeout.
 */
export function startServer(env: Record<string, string | undefined> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_PORT: "0", ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  // A test cancelled before readiness still stops its server. The close listener removes this for servers that ended.
  const cleanup = () => { child.kill("SIGKILL"); };
  process.once("exit", cleanup);
  child.once("close", () => { process.off("exit", cleanup); });
  let printed = "";
  const output = () => printed;
  child.stdout?.on("data", chunk => { printed += chunk.toString(); });
  child.stderr?.on("data", chunk => { printed += chunk.toString(); });
  return new Promise<{ child: typeof child; port: number; url: string; output: () => string }>((resolve, reject) => {
    child.on("message", message => {
      const { type, port } = message as { type?: string; port?: number };
      if (type === "listening" && port) resolve({ child, port, url: `http://127.0.0.1:${port}`, output });
    });
    child.once("error", reject);
    // A descendant can hold the output pipes after the server dies. Reject on exit, with the stderr captured so far.
    child.once("exit", (code, signal) => reject(new Error(`Server did not start: it exited with ${signal ?? code}\n${printed}`)));
  });
}

/** For a server that must refuse to start: resolves with `startServer`'s error. One that listens instead is stopped. */
export async function refusedStart(env: Record<string, string | undefined>): Promise<string> {
  const started = await startServer(env).catch((error: Error) => error);
  if (started instanceof Error) return started.message;
  started.child.kill("SIGKILL");
  throw new Error(`The server started when it should have refused:\n${started.output()}`);
}
