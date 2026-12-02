import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type Route } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";
import { PI_INSTALL_URL, PI_MIN_VERSION, PI_PROVIDERS_URL } from "../shared/pi.js";

const settings = { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" };
const setup = "Set up";
// What the doctor says about a Pi that is too old and has no provider: the fixes carry Pi's setup docs.
const doctor = [
  { status: "fail", name: "pi", detail: `pi 0.99.2 is too old; Topiary needs Pi ${PI_MIN_VERSION} or newer`, fix: `Run \`pi update\`, or see ${PI_INSTALL_URL}` },
  { status: "fail", name: "pi models", detail: "pi lists no models", fix: `Set up a provider in Pi (${PI_PROVIDERS_URL}): sign in with \`/login\` in \`pi\`` },
];

/** Opens Topiary with `boards` answering /api/boards; every other route is empty. */
async function openToday(browser: Browser, server: ViteDevServer, boards: (route: Route) => Promise<void>) {
  const page = await browser.newPage();
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards") return boards(route);
    if (path === "/api/settings") return route.fulfill({ json: settings });
    if (path === "/api/doctor") return route.fulfill({ json: doctor });
    await route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  return page;
}

test("setup and its Pi help show only once the boards list has loaded empty", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const empty = await openToday(browser, server, route => route.fulfill({ json: [] }));
    await empty.getByRole("heading", { name: setup }).waitFor();
    await empty.getByText(`Topiary needs Pi ${PI_MIN_VERSION} or newer`).waitFor();
    assert.equal(await empty.getByRole("link", { name: PI_INSTALL_URL }).getAttribute("href"), PI_INSTALL_URL);
    assert.equal(await empty.getByRole("link", { name: PI_PROVIDERS_URL }).getAttribute("href"), PI_PROVIDERS_URL);
    assert.match((await empty.getByRole("link", { name: "What a run can do on this machine" }).getAttribute("href"))!, /docs\/security\.md$/);

    // While a nonempty list is still on its way, an existing user must not land on setup.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const loading = await openToday(browser, server, async route => { await held; await route.fulfill({ json: [{ id: "one", repo: "/tmp/one" }] }); });
    await loading.getByText("Nothing needs you.").waitFor();
    assert.equal(await loading.getByRole("heading", { name: setup }).count(), 0, "no setup while /api/boards is pending");
    release();
    await loading.getByRole("button", { name: "one", exact: true }).waitFor();
    assert.equal(await loading.getByRole("heading", { name: setup }).count(), 0, "no setup once boards arrive");

    // The first load and the first poll fail; a later poll's empty list brings setup up without a reload.
    let calls = 0, up = false;
    let failedTwice!: () => void;
    const twice = new Promise<void>(resolve => { failedTwice = resolve; });
    const recovering = await openToday(browser, server, async route => {
      if (up) return route.fulfill({ json: [] });
      if (++calls === 2) failedTwice();
      await route.fulfill({ status: 500, json: { error: "down" } });
    });
    await twice;
    await recovering.getByText("Nothing needs you.").waitFor();
    assert.equal(await recovering.getByRole("heading", { name: setup }).count(), 0, "a failed boards request is not an empty board list");
    up = true;
    await recovering.getByRole("heading", { name: setup }).waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});
