import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer as createVite } from "vite";
import { isLoopback, startRefusal } from "../server/access.js";

async function freePort() {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("no port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

function call(port: number, host: string, method = "GET", origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: host };
    if (origin) headers.Origin = origin;
    const req = httpRequest({ host: "127.0.0.1", port, path: "/api/boards", method, headers }, res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end();
  });
}

/** Starts the server. A `cwd` other than the checkout serves its own dist/, such as a stub UI. */
async function withServer(env: Record<string, string>, run: (port: number) => Promise<void>, cwd = process.cwd()) {
  const home = mkdtempSync(join(tmpdir(), "topiary-remote-"));
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../server/index.ts", import.meta.url))], {
    cwd,
    env: { ...process.env, TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(port), ...env },
    stdio: "ignore",
  });
  try {
    const deadline = Date.now() + 8000;
    while (true) {
      try { await call(port, "127.0.0.1"); break; }
      catch { if (Date.now() > deadline) throw new Error("Server did not start"); await new Promise(r => setTimeout(r, 25)); }
    }
    await run(port);
  } finally { child.kill(); }
}

test("remote hostnames are rejected unless listed in TOPIARY_ALLOWED_HOSTS", async () => {
  await withServer({}, async port => {
    assert.equal(await call(port, "mochi:4317"), 403);
  });
  await withServer({ TOPIARY_ALLOWED_HOSTS: "mochi, mochi.tail1234.ts.net" }, async port => {
    assert.equal(await call(port, "mochi:4317"), 200);
    assert.equal(await call(port, "MOCHI.tail1234.ts.net"), 200);
    assert.equal(await call(port, "evil.example"), 403);
    assert.notEqual(await call(port, "mochi", "POST", "https://mochi.tail1234.ts.net"), 403);
    assert.equal(await call(port, "mochi", "POST", "https://evil.example"), 403);
  });
});

test("the server refuses a non-loopback address without TOPIARY_TOKEN, before touching its data", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-refuse-"));
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_HOST: "0.0.0.0", HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(await freePort()) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  for await (const chunk of child.stderr!) stderr += chunk;
  const code = await new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once("close", resolve); });
  assert.equal(code, 1);
  assert.match(stderr, /will not listen on 0\.0\.0\.0 without TOPIARY_TOKEN/);
  assert.match(stderr, /start agents that run commands/);
  assert.match(stderr, /TOPIARY_ALLOW_NO_TOKEN=1/);
  assert.equal(existsSync(join(home, "data", "server.lock")), false);
});

test("only loopback addresses start without a token, unless the override is set", () => {
  const token = "0123456789abcdef";
  for (const host of ["", "127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"]) {
    assert.ok(isLoopback(host || "127.0.0.1"), host);
    assert.equal(startRefusal({ TOPIARY_HOST: host }), null, host);
  }
  for (const host of ["0.0.0.0", "::", "100.64.0.10", "mochi", "128.0.0.1"]) {
    assert.match(startRefusal({ TOPIARY_HOST: host }) ?? "", /without TOPIARY_TOKEN/, host);
    assert.equal(startRefusal({ TOPIARY_HOST: host, TOPIARY_TOKEN: token }), null, host);
    assert.equal(startRefusal({ TOPIARY_HOST: host, TOPIARY_ALLOW_NO_TOKEN: "1" }), null, host);
  }
});

test("a token must fit a Bearer header and a cookie unchanged: 16 to 256 of A-Z a-z 0-9 . _ ~ + / = -", () => {
  for (const good of ["0123456789abcdef", "A".repeat(256), "aB3.9_x~y+z/w=v-u0", "kq3Zl0V8b2y+Xf/9mWc7uA=="])
    assert.equal(startRefusal({ TOPIARY_HOST: "0.0.0.0", TOPIARY_TOKEN: good }), null, good);
  for (const bad of ["short", "A".repeat(257), "with a space 0123456", "ünïcödé-0123456789", "semi;colon-0123456789", "quote\"0123456789abc", "comma,0123456789abcd"])
    assert.match(startRefusal({ TOPIARY_HOST: "0.0.0.0", TOPIARY_TOKEN: bad }) ?? "", /16 to 256 characters/, bad);
});

test("the server will not start with a token outside that format", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-badtoken-"));
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, TOPIARY_TOKEN: "x".repeat(300), HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PORT: String(await freePort()) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  for await (const chunk of child.stderr!) stderr += chunk;
  assert.equal(await new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once("close", resolve); }), 1);
  assert.match(stderr, /TOPIARY_TOKEN must be 16 to 256 characters/);
});

const token = "a".repeat(20) + "/b+c=d";
const bearer = { Authorization: `Bearer ${token}` };
/** A checkout stand-in whose dist/ holds a stub UI, so the server hosts a UI under TOPIARY_SERVE_UI=1. */
function stubUi() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-ui-"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.html"), "<!doctype html><title>Topiary board</title><h1>The board</h1>");
  return dir;
}
/** Posts the sign-in form the way a browser does. `redirect: manual` keeps the 303 and its cookie visible. */
const signIn = (base: string, value: string, extra: Record<string, string> = {}, next = "/board/x") => fetch(`${base}/api/session`, {
  method: "POST", redirect: "manual",
  headers: { "Content-Type": "application/x-www-form-urlencoded", ...extra },
  body: new URLSearchParams({ token: value, next }).toString(),
});

test("with TOPIARY_TOKEN set, API calls, metrics and the CLI need the token", async () => {
  await withServer({ TOPIARY_TOKEN: token, TOPIARY_METRICS: "1" }, async port => {
    const base = `http://127.0.0.1:${port}`;
    const refused = await fetch(`${base}/api/boards`);
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).code, "token_required");
    assert.equal((await fetch(`${base}/api/boards`, { headers: { Authorization: `Bearer ${token}x` } })).status, 401);
    assert.equal((await fetch(`${base}/api/boards`, { headers: bearer })).status, 200);
    assert.equal((await fetch(`${base}/metrics`)).status, 401);
    assert.equal((await fetch(`${base}/metrics`, { headers: bearer })).status, 200);

    const cli = async (env: Record<string, string>) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url)), "boards", "--json"], { env: { ...process.env, TOPIARY_URL: base, ...env } });
      let output = "";
      for await (const chunk of child.stdout) output += chunk;
      for await (const chunk of child.stderr) output += chunk;
      return { code: await new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once("close", resolve); }), output };
    };
    assert.deepEqual(await cli({ TOPIARY_TOKEN: token }), { code: 0, output: "[]\n" });
    const without = await cli({});
    assert.equal(without.code, 1);
    assert.match(without.output, /Topiary 401: .*TOPIARY_TOKEN/);
  });
});

test("the sign-in form posts the token, sets an HttpOnly cookie, and makes it Secure only over HTTPS", async () => {
  await withServer({ TOPIARY_TOKEN: token, TOPIARY_SERVE_UI: "1" }, async port => {
    const base = `http://127.0.0.1:${port}`;
    // A page load gets the form, which posts to /api/session with the page it came from as next.
    const page = await fetch(`${base}/board/x?card=1`);
    assert.equal(page.status, 401);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
    const html = await page.text();
    assert.match(html, /<form method="post" action="\/api\/session">/);
    assert.match(html, /name="next" value="\/board\/x\?card=1"/);
    assert.doesNotMatch(html, /<script/);
    assert.equal((await fetch(`${base}/api/sign-in`)).status, 200);

    const wrong = await signIn(base, "not the token");
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.match(await wrong.text(), /role="alert">That is not this server&#39;s TOPIARY_TOKEN/);
    assert.equal((await signIn(base, token, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await fetch(`${base}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })).status, 415);

    const overHttp = await signIn(base, token, { Origin: base });
    assert.equal(overHttp.status, 303);
    assert.equal(overHttp.headers.get("location"), "/board/x");
    const cookie = overHttp.headers.get("set-cookie") ?? "";
    assert.equal(cookie, `topiary_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000`);
    assert.equal((await fetch(`${base}/api/boards`, { headers: { Cookie: cookie.split(";")[0] } })).status, 200);
    // Behind tailscale serve or another HTTPS proxy, the browser posts from https:// on the same Host, and the cookie is Secure.
    const proxied = await signIn(base, token, { Origin: `https://127.0.0.1:${port}`, "X-Forwarded-Proto": "https" });
    assert.equal(proxied.status, 303);
    assert.match(proxied.headers.get("set-cookie") ?? "", /; Secure$/);
    assert.equal((await signIn(base, token, { Origin: `https://127.0.0.1:${port}` })).status, 403, "https origin without a proxy saying so");
    assert.equal((await signIn(base, token, { Origin: "https://evil.example", "X-Forwarded-Proto": "https" })).status, 403);
    // next only ever leads back to this server.
    for (const next of ["//evil.example/", "https://evil.example/", "/\\evil.example"])
      assert.equal((await signIn(base, token, {}, next)).headers.get("location"), "/", next);
  }, stubUi());
});

test("a server that does not host the UI shows no sign-in page", async () => {
  await withServer({ TOPIARY_TOKEN: token, TOPIARY_SERVE_UI: "" }, async port => {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 401);
    assert.equal((await page.json()).code, "token_required");
  }, stubUi());
});

test("a cookie issued over HTTPS is not sent over plain HTTP; one issued over HTTP is", async () => {
  // Chromium maps a hostname to loopback here, because it treats 127.0.0.1 itself as secure and would send the cookie.
  process.env.TOPIARY_TEST_BROWSER = "chromium";
  await withServer({ TOPIARY_TOKEN: token, TOPIARY_ALLOWED_HOSTS: "topiary.test" }, async port => {
    const base = `http://127.0.0.1:${port}`;
    const issued = async (extra: Record<string, string>) => (await signIn(base, token, extra)).headers.get("set-cookie") ?? "";
    const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP topiary.test 127.0.0.1"] });
    try {
      for (const [cookie, status] of [[await issued({ "X-Forwarded-Proto": "https" }), 401], [await issued({}), 200]] as const) {
        const context = await browser.newContext();
        const [pair] = cookie.split(";");
        await context.addCookies([{ name: pair.split("=")[0], value: pair.slice(pair.indexOf("=") + 1), domain: "topiary.test", path: "/", httpOnly: true, sameSite: "Lax", secure: /; Secure/.test(cookie) }]);
        const response = await (await context.newPage()).goto(`http://topiary.test:${port}/api/boards`);
        assert.equal(response?.status(), status, cookie);
        await context.close();
      }
    } finally { await browser.close(); }
  });
});

test("a fresh browser session gets 401 for an attachment, so the desktop app keeps attachments in its signed-in webview", async () => {
  await withServer({ TOPIARY_TOKEN: token }, async port => {
    const base = `http://127.0.0.1:${port}`;
    const repo = mkdtempSync(join(tmpdir(), "topiary-repo-"));
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
    const post = async (path: string, value: unknown) => (await fetch(`${base}/api${path}`, { method: "POST", headers: { ...bearer, "Content-Type": "application/json" }, body: JSON.stringify(value) })).json();
    const board = await post("/boards", { repo });
    const card = await post(`/boards/${board.id}/cards`, { title: "Notes", body: "" });
    const files = `/api/boards/${board.id}/cards/${card.id}/attachments`;
    const file = await (await fetch(`${base}${files}?name=note.txt`, { method: "POST", headers: { ...bearer, "Content-Type": "text/plain" }, body: "hello" })).json();
    const cookie = (await signIn(base, token, { Origin: base })).headers.get("set-cookie") ?? "";
    const browser = await chromium.launch();
    try {
      const signedIn = await browser.newContext();
      const [pair] = cookie.split(";");
      await signedIn.addCookies([{ name: "topiary_token", value: pair.slice(pair.indexOf("=") + 1), url: base }]);
      // Each context's request client sends that browser session's cookies; the file downloads rather than opens.
      const opened = await signedIn.request.get(`${base}${files}/${file.id}`);
      assert.equal(opened.status(), 200);
      assert.equal(await opened.text(), "hello");
      // The system browser starts without Topiary's cookie.
      const fresh = await (await browser.newContext()).request.get(`${base}${files}/${file.id}`);
      assert.equal(fresh.status(), 401);
      assert.equal((await fresh.json()).code, "token_required");
    } finally { await browser.close(); }
  });
});

test("the web app sends a browser without the token to sign in, and the cookie then opens the board", async () => {
  await withServer({ TOPIARY_TOKEN: token }, async port => {
    // vite.config.ts reads the proxy target when the dev server loads it.
    process.env.TOPIARY_API_TARGET = `http://127.0.0.1:${port}`;
    const vite = await createVite({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
    delete process.env.TOPIARY_API_TARGET;
    await vite.listen();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(new URL("/", vite.resolvedUrls!.local[0]).href);
      await page.waitForURL(/\/api\/sign-in$/);
      await page.getByLabel("Token").fill("not the token");
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("alert").getByText("That is not this server's TOPIARY_TOKEN").waitFor();
      await page.getByLabel("Token").fill(token);
      const boards = page.waitForResponse(response => new URL(response.url()).pathname === "/api/boards");
      await page.getByRole("button", { name: "Sign in" }).click();
      assert.equal((await boards).status(), 200);
      assert.equal(new URL(page.url()).pathname, "/");
      const cookies = await page.context().cookies();
      assert.ok(cookies.some(item => item.name === "topiary_token" && item.httpOnly));
    } finally { await browser.close(); await vite.close(); }
  });
});

test("signing in works with JavaScript off and never puts the token in a URL", async () => {
  await withServer({ TOPIARY_TOKEN: token, TOPIARY_SERVE_UI: "1" }, async port => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ javaScriptEnabled: false });
      const urls: string[] = [];
      page.on("request", request => urls.push(request.url()));
      await page.goto(`http://127.0.0.1:${port}/board/x`);
      await page.getByLabel("Token").fill(token);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("heading", { name: "The board" }).waitFor();
      assert.equal(new URL(page.url()).pathname, "/board/x");
      assert.ok(urls.every(url => !url.includes(encodeURIComponent(token)) && !url.includes("token=")), urls.join("\n"));
    } finally { await browser.close(); }
  }, stubUi());
});
