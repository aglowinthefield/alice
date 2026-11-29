import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, killTree, posixShell, spawnTree, windowsCommandLine, worktrunkVersion } from "../server/platform.js";

function withDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-platform-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("commands are untouched off Windows", () => {
  assert.deepEqual(command("pi", ["-x"], "linux"), ["pi", ["-x"]]);
});

test("on Windows an npm .cmd shim runs its script under node", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "node_modules", "pi", "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pi", "dist", "cli.js"), "");
    // Named in PATHEXT case: Windows matches extensions case-insensitively, but this test may run on a case-sensitive disk.
    writeFileSync(
      join(dir, "pi.CMD"),
      '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pi\\dist\\cli.js" %*\r\n',
    );
    const [file, args] = command(
      "pi",
      ["--print", 'a "quoted"\nprompt'],
      "win32",
      { PATH: dir, PATHEXT: ".EXE;.CMD" },
    );
    assert.equal(file, process.execPath);
    assert.deepEqual(args, [
      join(dir, "node_modules", "pi", "dist", "cli.js"),
      "--print",
      'a "quoted"\nprompt',
    ]);
  }));

test("on Windows an npm shim wins over the extensionless sh script npm installs beside it", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "node_modules", "pi", "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pi", "dist", "cli.js"), "");
    writeFileSync(
      join(dir, "pi"),
      '#!/bin/sh\nexec node "$basedir/node_modules/pi/dist/cli.js" "$@"\n',
    );
    writeFileSync(
      join(dir, "pi.CMD"),
      '@ECHO off\r\n"%dp0%\\node_modules\\pi\\dist\\cli.js" %*\r\n',
    );
    assert.equal(
      command("pi", [], "win32", { PATH: dir, PATHEXT: ".EXE;.CMD" })[0],
      process.execPath,
    );
    assert.equal(
      command(join(dir, "pi"), [], "win32", {
        PATH: "",
        PATHEXT: ".EXE;.CMD",
      })[0],
      process.execPath,
    );
  }));

test("on Windows an .exe on PATH is resolved and an unknown name is left alone", () =>
  withDir((dir) => {
    writeFileSync(join(dir, "wt.EXE"), "");
    assert.deepEqual(
      command("wt", ["--version"], "win32", { PATH: dir, PATHEXT: ".EXE" }),
      [join(dir, "wt.EXE"), ["--version"]],
    );
    assert.deepEqual(
      command("nope", [], "win32", { PATH: dir, PATHEXT: ".EXE" }),
      ["nope", []],
    );
  }));

// Windows Terminal's `wt.exe` app alias opens a dialog for `--version`, so Topiary must not run it to ask.
// The fake is a shell script, which only runs off Windows.
test("on Windows a wt under WindowsApps is never run to check for Worktrunk", { skip: process.platform === "win32" && "needs a shebang script" }, () =>
  withDir((dir) => {
    const marker = join(dir, "ran");
    for (const sub of ["WindowsApps", "bin"]) {
      mkdirSync(join(dir, sub));
      writeFileSync(join(dir, sub, "wt.EXE"), `#!/bin/sh\necho ${sub} >> '${marker}'\necho 'wt v0.9.0'\n`);
      chmodSync(join(dir, sub, "wt.EXE"), 0o755);
    }
    assert.equal(worktrunkVersion("wt", "win32", { PATH: join(dir, "WindowsApps"), PATHEXT: ".EXE" }), undefined);
    assert.ok(!existsSync(marker));
    assert.equal(worktrunkVersion("wt", "win32", { PATH: join(dir, "bin"), PATHEXT: ".EXE" }), "wt v0.9.0");
  }));

test("on Windows sh.exe is found beside a git.exe that PATH resolves, wherever Git is installed", () =>
  withDir((dir) => {
    mkdirSync(join(dir, "Git", "cmd"), { recursive: true });
    mkdirSync(join(dir, "Git", "usr", "bin"), { recursive: true });
    writeFileSync(join(dir, "Git", "cmd", "git.EXE"), "");
    writeFileSync(join(dir, "Git", "usr", "bin", "sh.exe"), "");
    const env = { PATH: join(dir, "Git", "cmd"), PATHEXT: ".EXE;.CMD" };
    assert.equal(
      posixShell("win32", env),
      join(dir, "Git", "usr", "bin", "sh.exe"),
    );
    assert.equal(posixShell("linux", env), "/bin/sh");
    assert.equal(
      posixShell("win32", { PATH: join(dir, "nowhere"), PATHEXT: ".EXE" }),
      undefined,
    );
  }));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A node process that starts a long-lived descendant, prints its pid, then runs `after`. */
function parentOfDescendant(after: string) {
  // On Windows a detached descendant leaves the job libuv gives each child, as one started through a shell would;
  // only Topiary's own job still holds it. Off Windows it stays in the process group.
  const descendant = `require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:["ignore","inherit","inherit"],detached:process.platform==="win32"})`;
  return spawnTree(process.execPath, ["-e", `const c=${descendant};console.log(c.pid);${after}`], { stdio: ["ignore", "pipe", "inherit"] });
}

async function killsDescendant(after: string, waitForExit: boolean) {
  const child = parentOfDescendant(after);
  const grandchild = await new Promise<number>((resolve) =>
    child.stdout!.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
  );
  if (waitForExit && child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    assert.ok(alive(grandchild), "descendant is running");
    assert.equal(killTree(child), true);
    await closed;
    for (let i = 0; i < 50 && alive(grandchild); i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(grandchild), false, "descendant is gone");
  } finally {
    try {
      process.kill(grandchild, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

test("killTree ends a spawnTree child and a long-lived descendant", () =>
  killsDescendant("setInterval(()=>{},1000)", false));

// The descendant keeps stdout open, so `close` never fires on its own; off Windows it keeps the process group alive.
test("killTree ends a descendant that outlives its parent while holding the output pipe", () =>
  killsDescendant("process.exit(0)", true));

test("spawnTree passes arguments through unchanged and returns the exit code", async () => {
  const args = ["plain", "", "two words", 'say "hi"', "trailing\\", 'back\\"slash', "line\nbreak", "C:\\Program Files\\"];
  const child = spawnTree(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)));process.exit(7)", ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.deepEqual(JSON.parse(out), args);
  assert.equal(code, 7);
});

test("Windows command lines quote only what the C runtime would split", () => {
  assert.equal(
    windowsCommandLine(["a", "", "b c", 'q"t', "end\\", 'x\\"y']),
    'a "" "b c" "q\\"t" end\\ "x\\\\\\"y"',
  );
});
