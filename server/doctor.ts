// The setup checks for the machine Topiary runs on: Node, Git, Pi, Worktrunk, gh and the data directory.
// `topiary doctor` prints them, and the setup screen (GET /api/doctor) shows them with their fixes.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { DoctorCheck } from "../shared/wire.ts";
import { dataDir } from "./data-dir.ts";
import { worktrunkVersion } from "./platform.ts";

type Result = { ok: boolean; missing?: boolean; hint?: string; output: string };

/** Runs a command without blocking the server. Bare names like `pi` are npm `.cmd` shims on Windows, which only a shell can run. */
export function run(bin: string, args: string[], timeout = 20_000, env: NodeJS.ProcessEnv = process.env): Promise<Result> {
  const win = process.platform === "win32";
  return new Promise(resolve => execFile(bin, args, { encoding: "utf8", timeout, maxBuffer: 4_000_000, shell: win, env: { ...env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
    const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // execvp reports EACCES instead of ENOENT for a missing binary when a PATH directory is unreadable.
    if (code === "EACCES") resolve({ missing: true, ok: false, output, hint: "not found or not executable" });
    else if (code === "ENOENT" || (win && error && /not recognized/.test(output))) resolve({ missing: true, ok: false, output });
    else if (error && typeof code !== "number") resolve({ ok: false, output: output || error.message });
    else resolve({ ok: !error, output });
  }));
}

export const firstLine = (text: string) => text.split("\n").find(line => line.trim())?.trim() ?? "";

function nodeCheck(): DoctorCheck {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 24 ? { status: "pass", name: "node", detail: `v${process.versions.node}` }
    : { status: "fail", name: "node", detail: `v${process.versions.node}; Topiary needs Node 24 or newer`, fix: "Install Node 24 or newer from https://nodejs.org" };
}

async function gitChecks(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const version = await run("git", ["--version"], undefined, env);
  if (!version.ok) return [{ status: "fail", name: "git", detail: version.missing ? "git not found on PATH" : firstLine(version.output), fix: "Install Git from https://git-scm.com/downloads" }];
  // Without one, Topiary's commits fall back to its own name (see git-identity.ts) and an agent's own `git commit` fails.
  const ident = await run("git", ["var", "GIT_COMMITTER_IDENT"], undefined, env);
  return [
    { status: "pass", name: "git", detail: firstLine(version.output) },
    ident.ok ? { status: "pass", name: "git identity", detail: firstLine(ident.output).replace(/>.*$/, ">") }
      : { status: "fail", name: "git identity", detail: "git has no committer name or email; card commits would be authored as Topiary <topiary@localhost>", fix: 'Run `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`' },
  ];
}

async function piChecks(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const bin = env.TOPIARY_PI_BIN ?? "pi";
  const version = await run(bin, ["--version"], undefined, env);
  if (!version.ok) return [version.missing ? { status: "fail", name: "pi", detail: `${bin} ${version.hint ?? "not found"}`, fix: "Install Pi from https://pi.dev, or set TOPIARY_PI_BIN to its path" }
    : { status: "fail", name: "pi", detail: `${bin} --version failed: ${firstLine(version.output)}` }];
  const list = await run(bin, ["--list-models"], 60_000, env);
  // Same table shape the server parses: a "provider model ..." header, then one model per line.
  const models = list.ok ? list.output.split("\n").map(line => line.trim().split(/\s+/)).filter(([provider, model]) => provider && model && provider !== "provider") : [];
  return [
    { status: "pass", name: "pi", detail: `${bin} ${firstLine(version.output)}` },
    models.length ? { status: "pass", name: "pi models", detail: `${models.length} available` }
      : list.ok ? { status: "fail", name: "pi models", detail: "pi lists no models", fix: `Run \`${bin}\` and sign in with \`/login\`, or set a provider API key such as ANTHROPIC_API_KEY` }
      : { status: "fail", name: "pi models", detail: `${bin} --list-models failed: ${firstLine(list.output)}` },
  ];
}

function wtCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const bin = env.TOPIARY_WT_BIN ?? "wt";
  if (!bin) return { status: "pass", name: "worktrunk", detail: "turned off (TOPIARY_WT_BIN is empty)" };
  const version = worktrunkVersion(bin, process.platform, env);
  return version ? { status: "pass", name: "worktrunk", detail: bin === "wt" ? version : `${bin} ${version}` }
    : { status: "warn", name: "worktrunk", detail: `${bin} not usable; worktree hooks won't run (optional)`, fix: "Install Worktrunk from https://worktrunk.dev to run your repository's worktree hooks" };
}

/** gh only matters on GitHub pull request boards, so it fails only when one exists. */
async function ghCheck(env: NodeJS.ProcessEnv, boards: { integration?: string; repo: string }[] | null): Promise<DoctorCheck> {
  const bin = env.TOPIARY_GH_BIN || "gh";
  const needed = boards?.filter(board => board.integration === "github-pr").map(board => board.repo) ?? [];
  const problem = (status: string, fix: string): DoctorCheck => ({ status: needed.length ? "fail" : "warn", name: "gh", detail: `${status}; ${needed.length ? `needed by ${needed.join(", ")}` : "needed only for GitHub pull request boards"}`, fix });
  const auth = await run(bin, ["auth", "status"], undefined, env);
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
  const [git, pi, gh] = await Promise.all([gitChecks(env), piChecks(env), ghCheck(env, boards)]);
  return [nodeCheck(), ...git, ...pi, wtCheck(env), gh, dataDirCheck(env)];
}
