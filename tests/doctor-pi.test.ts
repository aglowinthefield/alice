import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PI_INSTALL_URL, PI_MIN_VERSION, PI_PROVIDERS_URL } from "../shared/pi.js";

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const help = "https://github.com/aglowinthefield/topiary/blob/main/docs/troubleshooting.md";

test("doctor fails a Pi older than the minimum and links Pi's setup docs", async t => {
  // A fake pi that prints FAKE_PI_VERSION and, like Pi 1.7.0 with no provider set up, exits 0 from --list-models
  // with a "No models available" message on stdout and a warning on stderr.
  const dir = mkdtempSync(join(tmpdir(), "topiary-fake-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "pi.mjs");
  writeFileSync(script, '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log(process.env.FAKE_PI_VERSION);\nelse { const message = "No models available. Use /login to log into a provider via OAuth or API key. See:\\n  /pi/docs/providers.md\\n  /pi/docs/models.md"; console.log(message); console.error("Warning: " + message); }\n');
  chmodSync(script, 0o755);
  const bin = process.platform === "win32" ? join(dir, "pi.cmd") : script;
  if (process.platform === "win32") writeFileSync(bin, `@node "${script}" %*\r\n`);
  const doctorWith = async (version: string) => {
    const child = spawn(process.execPath, [cli, "doctor"], { env: { ...process.env, TOPIARY_URL: "http://127.0.0.1:1", TOPIARY_PI_BIN: bin, FAKE_PI_VERSION: version } });
    let stdout = "";
    for await (const chunk of child.stdout) stdout += chunk;
    await new Promise(resolve => child.once("close", resolve));
    return stdout.split("\n").filter(line => /^\w+\tpi( models)?\t/.test(line));
  };
  const [old, models] = await doctorWith("0.99.2");
  assert.equal(old, `FAIL\tpi\t${bin} 0.99.2 is too old; Topiary needs Pi ${PI_MIN_VERSION} or newer; fix: Run \`pi update\`, or see ${PI_INSTALL_URL}; help: ${help}#pi`);
  assert.equal(models, `FAIL\tpi models\tpi lists no models; fix: Set up a provider in Pi (${PI_PROVIDERS_URL}): sign in with \`/login\` in \`${bin}\`, or set a provider API key such as ANTHROPIC_API_KEY; help: ${help}#pi-models`);
  assert.equal((await doctorWith(PI_MIN_VERSION))[0], `PASS\tpi\t${bin} ${PI_MIN_VERSION}`);
  assert.match((await doctorWith("10.0.0"))[0], /^PASS\tpi\t/, "each part compares as a number, not as text");
  assert.match((await doctorWith("pi dev build"))[0], /^WARN\tpi\t.*printed no version/);
});
