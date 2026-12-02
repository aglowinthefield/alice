import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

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

const other = { id: "other", repo: "/home/new/code/gadgets", icon: "topiary_smile", color: "violet", remoteUrl: "", integration: "local" };

type Options = {
  colorScheme?: "light" | "dark";
  width?: number;
  path?: string;
  /** Holds the doctor answer back until it resolves. */
  doctorAfter?: Promise<void>;
  /** The boards the server lists once the first one is added. */
  boardsAfterAdd?: unknown[];
  /** The repository check's answer, read at each request. */
  repositoryRoot?: () => unknown;
  /** How many board-list requests fail before the server answers. */
  failedBoardLists?: number;
};

/** Opens Topiary with no boards. Returns the page and the requests it sent, so a test can check what was created. */
async function open({ colorScheme = "light", width = 1440, path: start = "/", doctorAfter, boardsAfterAdd = [board], repositoryRoot = () => ({ root: board.repo, hasCommit: true }), failedBoardLists = 0 }: Options = {}) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme });
  const posts: { path: string; body: unknown }[] = [];
  let boards: unknown[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      posts.push({ path, body: request.postDataJSON() });
      if (path === "/api/boards") { boards = boardsAfterAdd; await route.fulfill({ status: 201, json: board }); return; }
      if (path === "/api/boards/board/cards") { await route.fulfill({ status: 201, json: { id: "first", title: "Fix typos in the README", body: "", repo: board.repo, source: "manual", status: "triage", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0, attempts: 0, reviewRounds: 0, runAgent: "", reviewAgent: "" } }); return; }
    }
    if (path === "/api/doctor" && doctorAfter) await doctorAfter;
    if (path === "/api/boards" && failedBoardLists > 0) { failedBoardLists--; await route.fulfill({ status: 500, json: { error: "Server busy" } }); return; }
    const data: Record<string, unknown> = {
      "/api/boards": boards,
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default-system" },
      "/api/doctor": checks,
      "/api/repository-root": repositoryRoot(),
    };
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL(start, url).href);
  return { page, posts };
}

const shoot = async (page: Page, name: string) => {
  if (process.env.TOPIARY_SETUP_SCREENSHOTS) await page.screenshot({ path: `${process.env.TOPIARY_SETUP_SCREENSHOTS}/${name}.png`, fullPage: true });
};

const addRepository = async (page: Page) => {
  await page.getByRole("combobox").fill("~/code/widgets");
  await page.getByRole("region", { name: "Repository" }).getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Fix typos in the README").waitFor();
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

test("the repository field waits until the checks and their fixes are on screen", async () => {
  let release!: () => void;
  const { page } = await open({ doctorAfter: new Promise<void>(resolve => { release = resolve; }) });
  try {
    await page.getByText("Waiting for the checks.").waitFor();
    assert.equal(await page.getByRole("combobox").count(), 0, "no repository can be added while the checks run");
    release();
    await page.getByRole("combobox").waitFor();
    assert.equal(await page.locator('[data-check="git identity"] code').count(), 2, "the Git fix is already shown when the field appears");
  } finally { await page.close(); }
});

test("Add repository in the sidebar opens setup while there are no boards", async () => {
  const { page } = await open({ path: "/logs" });
  try {
    await page.getByRole("button", { name: "Add repository" }).click();
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0, "not the Add repository dialog");
  } finally { await page.close(); }
});

test("a repository with no commits is refused with how to make the first one, and passes once it has one", async () => {
  const root = "/home/new/code/my widgets";
  let committed = false;
  const { page, posts } = await open({ repositoryRoot: () => ({ root, hasCommit: committed }) });
  try {
    await page.getByRole("combobox").fill("~/code/my widgets");
    const alert = page.getByRole("alert").filter({ hasText: "no commits yet" });
    await alert.waitFor();
    const text = await alert.innerText();
    assert.match(text, /^\/home\/new\/code\/my widgets has no commits yet/);
    assert.match(text, /inside that repository.*git commit --allow-empty -m "First commit"/);
    assert.doesNotMatch(text, /git -C/, "no command carries the unquoted path");
    const repository = page.getByRole("region", { name: "Repository" });
    const add = repository.getByRole("button", { name: "Add", exact: true });
    assert.equal(await add.isDisabled(), true);
    await shoot(page, "setup-no-commit");
    committed = true;
    await repository.getByRole("button", { name: "Check again" }).click();
    await alert.waitFor({ state: "detached" });
    assert.equal(await add.isEnabled(), true, "the same path passes once the commit exists");
    assert.equal(posts.length, 0);
  } finally { await page.close(); }
});

test("setup opens once the board list loads, even when the first request failed", async () => {
  const { page } = await open({ failedBoardLists: 1 });
  try {
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    await page.getByRole("button", { name: "Add repository" }).click();
    await page.getByRole("combobox").waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
  } finally { await page.close(); }
});

test("adding a repository from setup offers the sample card with its cost, and Create card makes it in Triage", async () => {
  const { page, posts } = await open({ colorScheme: "dark" });
  try {
    await page.getByRole("heading", { name: "Set up" }).waitFor();
    await addRepository(page);
    assert.match(await page.getByText(/About \$0\.10 to \$0\.50/).innerText(), /waits in Triage\. Moving it to Ready can start a paid run right away if the board's auto pickup is on/);
    assert.deepEqual(posts.find(item => item.path === "/api/boards")?.body, { repo: "~/code/widgets" });
    await shoot(page, "setup-first-card-dark");
    await page.getByRole("button", { name: "Create card" }).click();
    await page.getByRole("heading", { name: "Set up" }).waitFor({ state: "detached" });
    const created = posts.find(item => item.path === "/api/boards/board/cards")?.body as Record<string, unknown>;
    assert.equal(created.title, "Fix typos in the README");
    assert.equal(created.origin, "ui");
    assert.equal(created.triage, true, "auto pickup never starts it before you do");
  } finally { await page.close(); }
});

test("the pending sample stays on its own board, and Today and other boards open without Skip", async () => {
  const { page, posts } = await open({ boardsAfterAdd: [other, board] });
  try {
    await addRepository(page);
    await page.getByRole("button", { name: "gadgets", exact: true }).click();
    await page.locator('a[href="/board/other"]').click();
    await page.getByRole("heading", { name: "gadgets" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Set up" }).count(), 0, "another board shows its own lanes");
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.getByRole("heading", { name: "Today" }).waitFor();
    await page.getByRole("button", { name: "widgets", exact: true }).click();
    await page.locator('a[href="/board/board"]').click();
    await page.getByText("Fix typos in the README").waitFor();
    await page.getByRole("button", { name: "Create card" }).click();
    await page.getByRole("heading", { name: "Set up" }).waitFor({ state: "detached" });
    assert.equal(posts.filter(item => item.path === "/api/boards/board/cards").length, 1, "the sample goes to the board it was offered on");
  } finally { await page.close(); }
});

test("on a phone-width screen every fix command stays inside the page", async () => {
  const { page } = await open({ width: 390 });
  try {
    await page.locator('[data-check="git identity"] code').first().waitFor();
    const overflow = await page.evaluate(() => {
      const right = document.documentElement.clientWidth;
      return [...document.querySelectorAll('[data-check] code')].map(code => code.getBoundingClientRect()).filter(box => box.right > right + 0.5).length;
    });
    assert.equal(overflow, 0, "no command runs past the right edge");
    await shoot(page, "setup-narrow");
  } finally { await page.close(); }
});
