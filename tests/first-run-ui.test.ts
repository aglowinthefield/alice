import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type Route } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { PI_INSTALL_URL, PI_MIN_VERSION, PI_PROVIDERS_URL } from "../shared/pi.js";

const settings = { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" };
const prompt = "Add a repository from the sidebar to start.";

/** Opens Today with `boards` answering /api/boards; every other route is empty. */
async function openToday(browser: Browser, server: ViteDevServer, boards: (route: Route) => Promise<void>) {
  const page = await browser.newPage();
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards") return boards(route);
    if (path === "/api/settings") return route.fulfill({ json: settings });
    await route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  return page;
}

test("Today shows Pi setup help only once the boards list has loaded empty", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const empty = await openToday(browser, server, route => route.fulfill({ json: [] }));
    await empty.getByText(prompt).waitFor();
    await empty.getByText(`Cards run on Pi ${PI_MIN_VERSION} or newer.`).waitFor();
    assert.equal(await empty.getByRole("link", { name: "Install Pi" }).getAttribute("href"), PI_INSTALL_URL);
    assert.equal(await empty.getByRole("link", { name: "set up a model provider" }).getAttribute("href"), PI_PROVIDERS_URL);

    // While a nonempty list is still on its way, Today must not tell an existing user to set up Pi.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const loading = await openToday(browser, server, async route => { await held; await route.fulfill({ json: [{ id: "one", repo: "/tmp/one" }] }); });
    await loading.getByText("Nothing needs you.").waitFor();
    assert.equal(await loading.getByText(prompt).count(), 0, "no setup help while /api/boards is pending");
    release();
    await loading.getByRole("button", { name: "one", exact: true }).waitFor();
    assert.equal(await loading.getByText(prompt).count(), 0, "no setup help once boards arrive");

    // The first load and the first poll fail; a later poll's empty list brings the help up without a reload.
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
    assert.equal(await recovering.getByText(prompt).count(), 0, "a failed boards request is not an empty board list");
    up = true;
    await recovering.getByText(prompt).waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});
