import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";

// Today's two columns: what needs you on the left, what is running and what landed on the right.

let server: ViteDevServer;
let browser: Browser;

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const boards = [{ id: "board-a", repo: "/code/alpha", autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {}, cost24h: 0 }];
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
const card = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: `Card ${id}`, body: "", repo: "/code/alpha", status, source: "manual", priority: 0, createdAt: "2026-02-01T00:00:00.000Z", updatedAt: daysAgo(0), turns: 0, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", ...extra });

async function open(cards: ReturnType<typeof card>[], viewport = { width: 1400, height: 900 }) {
  const page = await browser.newPage({ viewport });
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: boards });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/cards" || path === "/api/boards/board-a/cards") return route.fulfill({ json: cards });
    return route.fulfill({ json: [] });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("heading", { name: "Today" }).waitFor();
  return page;
}

const titles = (page: Page, name: string) =>
  page.getByRole("region", { name }).getByRole("listitem").allInnerTexts().then(items => items.map(item => item.split("\n")[0]));

test("Needs you leaves out the stale reviews listed above it with their actions", async () => {
  const page = await open([
    card("stale", "review", { reviewSince: daysAgo(6) }),
    card("fresh", "review", { reviewSince: daysAgo(1) }),
    card("broken", "failed"),
  ]);
  try {
    await page.getByRole("region", { name: "Stale in review" }).getByRole("button", { name: "Approve" }).waitFor();
    assert.deepEqual(await titles(page, "Stale in review"), ["Card stale"]);
    assert.deepEqual(await titles(page, "Needs you"), ["Card fresh", "Card broken"]);
    // The tally still counts every card that needs you, stale ones included.
    assert.match(await page.getByRole("status", { name: "Since your last visit" }).innerText(), /3 need you/i);
  } finally { await page.close(); }
});

test("In progress stands beside Needs you, says when nothing runs, and stacks below it on a narrow page", async () => {
  const idle = await open([card("broken", "failed")]);
  try {
    const progress = idle.getByRole("region", { name: "In progress" });
    await progress.getByText("Nothing running.").waitFor();
    const [needs, live] = await Promise.all([idle.getByRole("region", { name: "Needs you" }).boundingBox(), progress.boundingBox()]);
    assert.ok(live!.x > needs!.x + needs!.width, "beside it on a wide page");
  } finally { await idle.close(); }
  const narrow = await open([card("broken", "failed")], { width: 800, height: 900 });
  try {
    const progress = narrow.getByRole("region", { name: "In progress" });
    await progress.getByText("Nothing running.").waitFor();
    const [needs, live] = await Promise.all([narrow.getByRole("region", { name: "Needs you" }).boundingBox(), progress.boundingBox()]);
    assert.ok(live!.y >= needs!.y + needs!.height, "below it on a narrow page");
  } finally { await narrow.close(); }
});

test("a running card in progress carries the grow mark; one waiting on GitHub does not", async () => {
  const page = await open([card("busy", "running"), card("waiting", "review", { reviewWait: "github" })]);
  try {
    const row = (title: string) => page.getByRole("region", { name: "In progress" }).getByRole("listitem").filter({ hasText: title });
    await row("Card waiting").waitFor();
    assert.equal(await row("Card busy").locator("svg.grow-mark").count(), 1);
    assert.equal(await row("Card waiting").locator("svg.grow-mark").count(), 0);
    // A 16px mark, not stretched across the row by a flex utility of the same name.
    assert.deepEqual(await row("Card busy").locator("svg.grow-mark").evaluate(mark => [mark.getBoundingClientRect().width, mark.getBoundingClientRect().height]), [16, 16]);
  } finally { await page.close(); }
});
