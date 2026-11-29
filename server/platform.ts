import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

/**
 * Finds `bin` the way Windows would: each PATH entry, trying every PATHEXT extension.
 * Node can't spawn a bare name like `pi` there, because npm installs `pi.cmd`.
 */
function findOnWindows(
  bin: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const pathExt = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  // The bare name counts only when it already carries an executable extension. npm also installs an extensionless
  // `pi` sh script beside `pi.cmd`, and Windows cannot spawn it.
  const exts = pathExt.some(
    (ext) => ext.toLowerCase() === extname(bin).toLowerCase(),
  )
    ? ["", ...pathExt]
    : pathExt;
  const dirs =
    /[\\/]/.test(bin) || isAbsolute(bin)
      ? [""]
      : (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  for (const dir of dirs)
    for (const ext of exts) {
      const candidate = dir ? join(dir, bin + ext) : bin + ext;
      if (existsSync(candidate)) return candidate;
    }
  return undefined;
}

/** The JavaScript file an npm `.cmd` shim runs, e.g. `"%dp0%\node_modules\pkg\dist\cli.js"`. */
function shimScript(shim: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const relative = /"%(?:~dp0|dp0%)[\\/]?([^"%]+?\.[cm]?js)"/i.exec(text)?.[1];
  if (!relative) return undefined;
  const script = resolve(dirname(shim), relative.replaceAll("\\", "/"));
  return existsSync(script) ? script : undefined;
}

/**
 * Command and arguments to pass to spawn/execFile for `bin`. Unchanged off Windows.
 * On Windows an npm `.cmd` shim becomes `node script.js ...`, because Node refuses to spawn
 * `.cmd` files without a shell and a shell would mangle prompts containing quotes and newlines.
 */
export function command(
  bin: string,
  args: string[],
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  if (platform !== "win32") return [bin, args];
  const file = findOnWindows(bin, env);
  if (!file) return [bin, args];
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args];
  const script = shimScript(file);
  return script ? [process.execPath, [script, ...args]] : [file, args];
}

/**
 * Worktrunk's version line (`wt v0.9.0`) when `wtBin` is Worktrunk, undefined for any other binary with that name
 * (wiredtiger ships one). On Windows, `wt` is usually the Windows Terminal app alias, which answers `--version` with
 * a popup dialog, so a `wt` under a WindowsApps directory is never run.
 */
export function worktrunkVersion(
  wtBin: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!wtBin) return undefined;
  if (platform === "win32" && /^WindowsApps$/i.test(basename(dirname(findOnWindows(wtBin, env) ?? "")))) return undefined;
  try {
    const out = execFileSync(...command(wtBin, ["--version"], platform, env), { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return /^wt v\d/.test(out) ? out.split("\n")[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The POSIX shell for user-written command lines (a board's verification command) and Git hooks: `/bin/sh` off
 * Windows, the `sh.exe` that ships with Git for Windows there. Undefined on Windows when none is found.
 */
export function posixShell(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (platform !== "win32") return "/bin/sh";
  const onPath = findOnWindows("sh", env);
  if (onPath) return onPath;
  // Git for Windows often puts only `<root>\\cmd` on PATH. Look beside the git.exe that PATH resolves, wherever it was installed.
  const roots: string[] = [];
  const git = findOnWindows("git", env);
  if (git) {
    let dir = dirname(git);
    for (let i = 0; i < 3; i++, dir = dirname(dir)) roots.push(dir);
  }
  for (const root of [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LocalAppData && join(env.LocalAppData, "Programs"),
  ])
    if (root) roots.push(join(root, "Git"));
  for (const root of roots)
    for (const rel of ["bin", join("usr", "bin")])
      if (existsSync(join(root, rel, "sh.exe")))
        return join(root, rel, "sh.exe");
  return undefined;
}

/**
 * The Windows launcher behind `spawnTree`, run by PowerShell. It starts the command in a new job object and waits for it.
 * The job has KILL_ON_JOB_CLOSE and the launcher holds its only handle, so when the launcher dies (killed, or its own
 * parent's libuv job closing) Windows ends every process in the job. Everything the command starts joins the job,
 * detached children included, so it ends as well, even after an intermediate parent has exited. BREAKAWAY_OK lets a
 * program that explicitly asks to leave the job do so instead of failing to start.
 */
const JOB_LAUNCHER = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class TopiaryJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long A; public long B; public uint Flags; public UIntPtr C; public UIntPtr D; public uint E; public UIntPtr F; public uint G; public uint H; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr A, B, C, D; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static int Run(string file, string args) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Extended info = new Extended();
    info.Basic.Flags = 0x2000 | 0x800; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info))) throw new Win32Exception();
    // No redirection: the command inherits the launcher's standard handles, which are the pipes Topiary reads.
    using (Process child = Process.Start(new ProcessStartInfo(file, args) { UseShellExecute = false })) {
      // Node takes far longer to boot than this call, so the command has started nothing outside the job yet.
      if (!AssignProcessToJobObject(job, child.Handle)) { child.Kill(); throw new Win32Exception(); }
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
'@
$file = $env:TOPIARY_JOB_FILE; $arguments = $env:TOPIARY_JOB_ARGS
Remove-Item Env:TOPIARY_JOB_FILE, Env:TOPIARY_JOB_ARGS -ErrorAction SilentlyContinue
exit ([TopiaryJob]::Run($file, $arguments))
`;

/** Joins arguments into a Windows command line that the C runtime (and Node) split back into the same arguments. */
export function windowsCommandLine(args: string[]): string {
  return args
    .map((arg) => {
      if (arg && !/[\s"]/.test(arg)) return arg;
      // Backslashes are literal unless they precede a quote, so only those runs (and a trailing one) are doubled.
      return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    })
    .join(" ");
}

/**
 * Spawns `bin` so that `killTree` can end it and everything it starts: in its own process group off Windows, and in
 * its own job object on Windows, through a PowerShell launcher that waits for it and passes on its exit code. Without
 * this, Stop on Windows ends only the one process, and a test runner or dev server the agent started outlives the run.
 * A process that leaves the group on purpose (`setsid`, a daemon) is out of reach off Windows.
 */
export function spawnTree(
  bin: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess {
  const [file, fileArgs] = command(bin, args);
  // A binary that cannot be found keeps Node's spawn error (ENOENT) rather than a launcher exit code.
  if (process.platform !== "win32" || !existsSync(file))
    return spawn(file, fileArgs, { ...options, detached: process.platform !== "win32" });
  const encoded = Buffer.from(JOB_LAUNCHER, "utf16le").toString("base64");
  return spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      ...options,
      windowsHide: true,
      env: {
        ...(options.env ?? process.env),
        TOPIARY_JOB_FILE: file,
        TOPIARY_JOB_ARGS: windowsCommandLine(fileArgs),
      },
    },
  );
}

/**
 * Stops a child and everything it started. For a child from `spawnTree` that is its process group, or on Windows its
 * job, so it also reaches processes whose own parent has already exited. On Windows a child from plain `spawn` gets
 * `taskkill /T`, which follows only live parents. The pipes are closed there so `close` still fires.
 */
export function killTree(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
  platform: string = process.platform,
): boolean {
  if (!child.pid) return child.kill(signal);
  if (platform === "win32") {
    // True when there was something to stop, as `child.kill()` reports; the child is already gone once taskkill returns.
    const wasRunning = child.exitCode === null && child.signalCode === null;
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.stdout?.destroy();
    child.stderr?.destroy();
    return wasRunning || child.kill(signal);
  }
  // The group outlives its leader while anything Pi started is still running, so this works after Pi has exited.
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return child.kill(signal);
  }
}
