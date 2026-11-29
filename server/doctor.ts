// The setup checks for the machine Topiary runs on: Node, Git, Pi, Worktrunk, gh and the data directory.
// `topiary doctor` prints them, and the setup screen (GET /api/doctor) shows them with their fixes.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseModelList } from "../shared/agent-models.ts";
import type { DoctorCheck } from "../shared/wire.ts";
import { dataDir } from "./data-dir.ts";
import { windowsTerminalAlias } from "./platform.ts";
import { addEnvSecrets, redact } from "./secrets.ts";

/** `output` is stdout then stderr; both have known secrets redacted, since checks show them in the browser and in bug reports. */
type Result = { ok: boolean; missing?: boolean; hint?: string; output: string; stdout: string };
type RunOptions = { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string };

/** Runs a command without blocking the server. Bare names like `pi` are npm `.cmd` shims on Windows, which only a shell can run. */
export function run(bin: string, args: string[], { timeout = 20_000, env = process.env, cwd }: RunOptions = {}): Promise<Result> {
  const win = process.platform === "win32";
  return new Promise(resolve => execFile(bin, args, { encoding: "utf8", timeout, cwd, maxBuffer: 4_000_000, shell: win, env: { ...env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
    const out = redact(stdout ?? ""), output = `${out}${redact(stderr ?? "")}`.trim();
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // execvp reports EACCES instead of ENOENT for a missing binary when a PATH directory is unreadable.
    if (code === "EACCES") resolve({ missing: true, ok: false, output, stdout: out, hint: "not found or not executable" });
    else if (code === "ENOENT" || (win && error && /not recognized/.test(output))) resolve({ missing: true, ok: false, output, stdout: out });
    else if (error && typeof code !== "number") resolve({ ok: false, output: output || redact(error.message), stdout: out });
    else resolve({ ok: !error, output, stdout: out });
  }));
}

const firstLine = (text: string) => text.split("\n").find(line => line.trim())?.trim() ?? "";

function nodeCheck(): DoctorCheck {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 24 ? { status: "pass", name: "node", detail: `v${process.versions.node}` }
    : { status: "fail", name: "node", detail: `v${process.versions.node}; Topiary needs Node 24 or newer`, fix: "Install Node 24 or newer from https://nodejs.org" };
}

/**
 * The committer identity every repository gets: global and system config and the environment. It runs in an empty
 * directory that Git may not search above, so an identity set only in the repository the server runs from, Topiary's
 * own checkout say, does not count for the repositories cards run in.
 */
async function identity(env: NodeJS.ProcessEnv): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), "topiary-identity-"));
  const { GIT_DIR: _gitDir, GIT_WORK_TREE: _workTree, ...rest } = env;
  try { return await run("git", ["var", "GIT_COMMITTER_IDENT"], { env: { ...rest, GIT_CEILING_DIRECTORIES: dirname(dir) }, cwd: dir }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

async function gitChecks(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const version = await run("git", ["--version"], { env });
  if (!version.ok) return [{ status: "fail", name: "git", detail: version.missing ? "git not found on PATH" : firstLine(version.output), fix: "Install Git from https://git-scm.com/downloads" }];
  // Without one, Topiary's commits fall back to its own name (see git-identity.ts) and an agent's own `git commit` fails.
  const ident = await identity(env);
  return [
    { status: "pass", name: "git", detail: firstLine(version.output) },
    ident.ok ? { status: "pass", name: "git identity", detail: firstLine(ident.output).replace(/>.*$/, ">") }
      : { status: "fail", name: "git identity", detail: "git has no committer name or email; card commits would be authored as Topiary <topiary@localhost>", fix: 'Run `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`' },
  ];
}

async function piChecks(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const bin = env.TOPIARY_PI_BIN ?? "pi";
  const version = await run(bin, ["--version"], { env });
  if (!version.ok) return [version.missing ? { status: "fail", name: "pi", detail: `${bin} ${version.hint ?? "not found"}`, fix: "Install Pi from https://pi.dev, or set TOPIARY_PI_BIN to its path" }
    : { status: "fail", name: "pi", detail: `${bin} --version failed: ${firstLine(version.output)}`, fix: `Run \`${bin} --version\` in a terminal to see the error, then reinstall Pi from https://pi.dev if it persists` }];
  const list = await run(bin, ["--list-models"], { timeout: 60_000, env });
  const models = list.ok ? parseModelList(list.stdout) : [];
  const signIn = `sign in with \`/login\` in \`${bin}\`, or set a provider API key such as ANTHROPIC_API_KEY`;
  return [
    { status: "pass", name: "pi", detail: `${bin} ${firstLine(version.output)}` },
    models.length ? { status: "pass", name: "pi models", detail: `${models.length} available` }
      : list.ok ? { status: "fail", name: "pi models", detail: "pi lists no models", fix: `Run \`${bin}\` and ${signIn}` }
      : { status: "fail", name: "pi models", detail: `${bin} --list-models failed: ${firstLine(list.output)}`, fix: `Run \`${bin} --list-models\` in a terminal to see the error. If it is about a provider, ${signIn}` },
  ];
}

async function wtCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const bin = env.TOPIARY_WT_BIN ?? "wt";
  if (!bin) return { status: "pass", name: "worktrunk", detail: "turned off (TOPIARY_WT_BIN is empty)" };
  const out = windowsTerminalAlias(bin, process.platform, env) ? null : await run(bin, ["--version"], { timeout: 5000, env });
  // Another program may answer to `wt` (wiredtiger ships one), so only Worktrunk's own version line counts.
  const version = out?.ok && /^wt v\d/.test(out.output) ? firstLine(out.output) : "";
  return version ? { status: "pass", name: "worktrunk", detail: bin === "wt" ? version : `${bin} ${version}` }
    : { status: "warn", name: "worktrunk", detail: `${bin} not usable; worktree hooks won't run (optional)`, fix: "Install Worktrunk from https://worktrunk.dev to run your repository's worktree hooks" };
}

/** gh only matters on GitHub pull request boards, so it fails only when one exists. */
async function ghCheck(env: NodeJS.ProcessEnv, boards: { integration?: string; repo: string }[] | null): Promise<DoctorCheck> {
  const bin = env.TOPIARY_GH_BIN || "gh";
  const needed = boards?.filter(board => board.integration === "github-pr").map(board => board.repo) ?? [];
  const problem = (status: string, fix: string): DoctorCheck => ({ status: needed.length ? "fail" : "warn", name: "gh", detail: `${status}; ${needed.length ? `needed by ${needed.join(", ")}` : "needed only for GitHub pull request boards"}`, fix });
  const auth = await run(bin, ["auth", "status"], { env });
  if (auth.missing) return problem(`${bin} not found`, "Install gh from https://cli.github.com, then run `gh auth login`");
  if (!auth.ok) return problem(`gh auth status failed: ${firstLine(auth.output)}`, "Run `gh auth login`");
  return { status: "pass", name: "gh", detail: "signed in" };
}

function dataDirCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const dir = dataDir(env);
  let existing = dir;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try { accessSync(existing, constants.W_OK); }
  catch { return { status: "fail", name: "data dir", detail: `${existing} is not writable (data dir ${dir})`, fix: "Make it writable, or set TOPIARY_DATA_DIR to a writable directory" }; }
  return { status: "pass", name: "data dir", detail: existing === dir ? dir : `${dir} (will be created)` };
}

/** The tool and data directory checks, run side by side. `boards` decides whether a missing gh fails or warns. */
export async function machineChecks(env: NodeJS.ProcessEnv, boards: { integration?: string; repo: string }[] | null): Promise<DoctorCheck[]> {
  addEnvSecrets(env);
  const [git, pi, wt, gh] = await Promise.all([gitChecks(env), piChecks(env), wtCheck(env), ghCheck(env, boards)]);
  return [nodeCheck(), ...git, ...pi, wt, gh, dataDirCheck(env)];
}

/**
 * Wraps `checks` so callers share one run: a call while it runs gets that run, and a call within `reuseMs` of it
 * finishing gets its result. Each run starts Pi and gh, so a page reloaded in a loop can't pile them up.
 */
export function sharedRun<T>(checks: () => Promise<T>, reuseMs = 3000): () => Promise<T> {
  let current: Promise<T> | null = null;
  let finishedAt: number | null = null;
  return () => {
    if (current && (finishedAt === null || Date.now() - finishedAt < reuseMs)) return current;
    finishedAt = null;
    current = checks().finally(() => { finishedAt = Date.now(); });
    return current;
  };
}
