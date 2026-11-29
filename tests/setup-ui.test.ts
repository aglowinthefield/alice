import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let browser: Browser;
let url: string;

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = server.resolvedUrls!.local[0];
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const checks = [
  { status: "pass", name: "node", detail: "v24.3.0" },
  { status: "pass", name: "git", detail: "git version 2.50.0" },
  { status: "fail", name: "git identity", detail: "git has no committer name or email; card commits would be authored as Topiary <topiary@localhost>", fix: 'Run `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`' },
  { status: "pass", name: "pi", detail: "pi 1.7.0" },
  { status: "pass", name: "pi models", detail: "12 available" },
  { status: "warn", name: "worktrunk", detail: "wt not usable; worktree hooks won't run (optional)", fix: "Install Worktrunk from https://worktrunk.dev to run your repository's worktree hooks" },
  { status: "warn", name: "gh", detail: "gh not found; needed only for GitHub pull request boards", fix: "Install gh from https://cli.github.com, then run `gh auth login`" },
  { status: "pass", name: "data dir", detail: "/home/new/.local/share/topiary" },
];
const board = { id: "board", repo: "/home/new/code/widgets", icon: "topiary_smile", color: "violet", remoteUrl: "", integration: "local" };

/** Opens Topiary with no boards. Returns the page and the requests it sent, so a test can check what was created. */
async function open(colorScheme: "light" | "dark" = "light") {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme });
  const posts: { path: string; body: unknown }[] = [];
  let boards: unknown[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      posts.push({ path, body: request.postDataJSON() });
      if (path === "/api/boards") { boards = [board]; await route.fulfill({ status: 201, json: board }); return; }
      if (path === "/api/boards/board/cards") { await route.fulfill({ status: 201, json: { id: "first", title: "Fix typos in the README", body: "", repo: board.repo, source: "manual", status: "ready", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0, attempts: 0, reviewRounds: 0, runAgent: "", reviewAgent: "" } }); return; }
    }
    const data: Record<string, unknown> = {
      "/api/boards": boards,
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default-system" },
      "/api/doctor": checks,
      "/api/repository-root": { root: board.repo },
    };
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(url);
  return { page, posts };
}

const shoot = async (page: Page, name: string) => {
  if (process.env.TOPIARY_SETUP_SCREENSHOTS) await page.screenshot({ path: `${process.env.TOPIARY_SETUP_SCREENSHOTS}/${name}.png`, fullPage: true });
};

test("with no boards, setup shows each failed check's fix before a repository or a card", async () => {
  const { page } = await open();
  try {
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    const identity = page.locator('[data-check="git identity"]');
    assert.match(await identity.innerText(), /Git identity\s*Fix this/i);
    assert.deepEqual(await identity.locator("code").allInnerTexts(), ['git config --global user.name "Your Name"', "git config --global user.email you@example.com"]);
    assert.equal(await page.locator('[data-check="node"] code').count(), 0, "a passing check shows no fix");
    assert.match(await page.getByRole("heading", { name: "Checks" }).locator("..").innerText(), /1 to fix/i);
    assert.equal(await page.getByText("Fix typos in the README").count(), 0, "the sample card waits for a repository");
    assert.equal(await page.getByText("Choose a repository").isVisible(), false, "the empty board is not shown");
    await shoot(page, "setup-light");
  } finally { await page.close(); }
});

test("adding a repository from setup offers the sample card with its cost, and Create card makes it in Ready", async () => {
  const { page, posts } = await open("dark");
  try {
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    await page.getByRole("combobox").fill("~/code/widgets");
    await page.getByRole("region", { name: "Repository" }).getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Fix typos in the README").waitFor();
    assert.match(await page.getByText(/About \$0\.10 to \$0\.50/).innerText(), /waits in Ready until you start it/);
    assert.deepEqual(posts.find(item => item.path === "/api/boards")?.body, { repo: "~/code/widgets" });
    await shoot(page, "setup-first-card-dark");
    await page.getByRole("button", { name: "Create card" }).click();
    await page.getByRole("heading", { name: "Set up" }).waitFor({ state: "detached" });
    const created = posts.find(item => item.path === "/api/boards/board/cards")?.body as Record<string, unknown>;
    assert.equal(created.title, "Fix typos in the README");
    assert.equal(created.origin, "ui");
    assert.equal(created.triage, undefined, "the card goes to Ready, where nothing runs until Start");
  } finally { await page.close(); }
});
