import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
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

const lastVisit = "2026-03-01T09:00:00.000Z";
const board = { autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {} };
const boards = [
  { ...board, id: "board-a", repo: "/code/alpha", cost24h: 1.25 },
  { ...board, id: "board-b", repo: "/code/beta", cost24h: 0.5 },
];
const card = (id: string, repo: string, status: string, updatedAt: string, extra: { reviewAction?: string } = {}) =>
  ({ id, title: `Card ${id}`, body: "", repo, status, source: "manual", priority: 0, createdAt: "2026-02-01T00:00:00.000Z", updatedAt, turns: 0, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", ...extra });

// Cards may carry more fields than `card` sets, such as reviewSince or reviewWait.
type TestCard = ReturnType<typeof card> & Record<string, unknown>;
async function open(options: { cards: TestCard[]; settings?: Record<string, unknown> }) {
  const page = await browser.newPage();
  const requests: { method: string; path: string; input: unknown }[] = [];
  const state = { cards: options.cards };
  await page.addInitScript(visit => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("alice-last-visit", visit); sessionStorage.setItem("seeded", "1"); } }, lastVisit);
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    requests.push({ method: request.method(), path, input: request.postDataJSON() });
    if (path === "/api/boards") return route.fulfill({ json: boards });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default", ...options.settings } });
    if (path === "/api/cards") return route.fulfill({ json: state.cards });
    if (/^\/api\/boards\/board-[ab]\/cards$/.test(path) && request.method() === "POST")
      return route.fulfill({ status: 201, json: { ...card("new", "/code/beta", "triage", "2026-03-02T00:00:00.000Z"), ...request.postDataJSON() } });
    if (/^\/api\/boards\/board-[ab]\/cards$/.test(path)) return route.fulfill({ json: state.cards.filter(item => path.includes("board-a") === (item.repo === "/code/alpha")) });
    if (path.endsWith("/approval")) return route.fulfill({ json: { pending: false } });
    if (path.endsWith("/review")) return route.fulfill({ json: { cardId: "x", fingerprint: "f".repeat(64), files: [] } });
    return route.fulfill({ json: [] });
  });
  await page.goto(url);
  return { page, requests, state };
}

const section = (page: Page, name: string) => page.getByRole("region", { name });
const titles = (page: Page, name: string) => section(page, name).getByRole("listitem").allInnerTexts().then(items => items.map(item => item.split("\n")[0]));

// Each repository's cards arrive on their own request, so a section can show nothing or part of its list at first.
async function eventually<T>(read: () => Promise<T>, expected: T, timeout = 10_000) {
  let actual = await read();
  for (const started = Date.now(); !isDeepStrictEqual(actual, expected) && Date.now() - started < timeout; actual = await read())
    await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(actual, expected);
}

test("Today opens first and gathers what needs you across every repository", async () => {
  const { page } = await open({ cards: [
    card("review-new", "/code/beta", "review", "2026-03-02T10:00:00.000Z"),
    card("review-old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"),
    card("broken", "/code/alpha", "failed", "2026-03-02T11:00:00.000Z"),
    card("busy", "/code/beta", "running", "2026-03-02T12:00:00.000Z"),
    card("merged", "/code/alpha", "done", "2026-03-02T08:00:00.000Z"),
    card("merged-before", "/code/alpha", "done", "2026-02-20T08:00:00.000Z"),
    card("idea", "/code/beta", "triage", "2026-03-02T08:00:00.000Z"),
  ] });
  try {
    await page.getByRole("heading", { name: "Today" }).waitFor();
    await eventually(() => titles(page, "Needs you"), ["Card review-old", "Card review-new", "Card broken"]);
    await eventually(() => titles(page, "In progress"), ["Card busy"]);
    await eventually(() => titles(page, "Finished since your last visit"), ["Card merged"]);
    await page.getByRole("status", { name: "Since your last visit" }).filter({ hasText: /1 merged.*3 need you.*\$1\.75 last 24h/ }).waitFor();
    await section(page, "In progress").getByRole("button", { name: /Card busy/ }).click();
    await page.getByRole("dialog").getByText("Card busy").waitFor();
  } finally { await page.close(); }
});

test("quick capture adds a Triage card to the chosen repository and remembers it", async () => {
  const { page, requests } = await open({ cards: [] });
  try {
    await page.getByText("Nothing needs you.").waitFor();
    await page.getByRole("combobox", { name: "Repository" }).selectOption({ label: "beta" });
    const input = page.getByRole("textbox", { name: "Capture a card" });
    await input.fill("Water the plants");
    await input.press("Enter");
    await page.getByText("Added to beta Triage").waitFor();
    assert.equal(await input.inputValue(), "");
    assert.deepEqual(requests.filter(item => item.method === "POST").map(item => [item.path, item.input]),
      [["/api/boards/board-b/cards", { title: "Water the plants", body: "", origin: "ui" }]]);
    await page.reload();
    assert.equal(await page.getByRole("combobox", { name: "Repository" }).inputValue(), "board-b");
  } finally { await page.close(); }
});

test("review queue walks Review cards oldest first and moves on once a card leaves Review", async () => {
  const { page, state } = await open({ cards: [
    card("second", "/code/beta", "review", "2026-03-02T10:00:00.000Z"),
    card("first", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"),
    card("third", "/code/alpha", "review", "2026-03-03T10:00:00.000Z"),
  ] });
  try {
    await page.getByRole("button", { name: "Review 3 cards" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card first" }).waitFor();
    assert.match(await dialog.getByRole("status", { name: "Review queue" }).innerText(), /1 of 3/);
    await dialog.getByRole("button", { name: "Next card" }).click();
    await dialog.getByRole("heading", { name: "Card second" }).waitFor();
    // Approving elsewhere (or here) moves the card to Done; the queue follows on the next poll.
    state.cards = state.cards.map(item => item.id === "second" ? { ...item, status: "done" } : item);
    await dialog.getByRole("heading", { name: "Card third" }).waitFor({ timeout: 10000 });
    assert.match(await dialog.getByRole("status", { name: "Review queue" }).innerText(), /3 of 3/);
    await dialog.getByRole("button", { name: "Finish" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
  } finally { await page.close(); }
});

test("the review queue shows a follow-up archived after it was dropped as Dropped, not as new", async () => {
  const { page } = await open({ cards: [card("parent", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
  try {
    // Today's card list leaves archived cards out, so the follow-up's card is only in the follow-ups lookup.
    const run = { id: "run", cardId: "parent", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Run the backfill", output: "", error: null, startedAt: "2026-03-01", finishedAt: "2026-03-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    await page.route("**/api/boards/board-a/cards/parent/runs", route => route.fulfill({ json: [run] }));
    await page.route("**/api/boards/board-a/cards/parent/follow-ups?runId=run", route =>
      route.fulfill({ json: [{ ...card("dropped", "/code/alpha", "archived", "2026-03-01T11:00:00.000Z"), attempts: 0, idempotencyKey: "follow-up:run:0" }] }));
    await page.getByRole("button", { name: "Review 1 card" }).click();
    const row = page.getByRole("dialog").getByTestId("follow-up");
    await row.getByText("Dropped").waitFor();
    assert.equal(await row.getByRole("button").count(), 0);
  } finally { await page.close(); }
});

// Resolves after the page has polled the card lists twice since now, so a change made to `state` was seen.
const polled = async (page: Page, requests: { method: string; path: string }[]) => {
  const count = () => requests.filter(item => item.method === "GET" && item.path.endsWith("/cards")).length;
  const start = count();
  for (let waited = 0; count() < start + 2; waited += 100) {
    assert.ok(waited < 10000, "the page polled the cards");
    await page.waitForTimeout(100);
  }
};
const openToday = (page: Page, name: RegExp, lane = "Needs you") => section(page, lane).getByRole("button", { name }).click();
const openBoard = async (page: Page, repo: string, title: string, lane?: string) => {
  await page.getByRole("button", { name: repo, exact: true }).click();
  await page.getByRole("link", { name: "Kanban" }).click();
  // Lanes of only Done or archived cards start collapsed.
  if (lane) await page.getByRole("button", { name: `Expand ${lane} lane` }).click();
  await page.locator("section[data-status]").getByText(title, { exact: true }).click();
};
const asStatus = (state: { cards: TestCard[] }, id: string, status: string) => {
  state.cards = state.cards.map(item => item.id === id ? { ...item, status } : item);
};

for (const terminal of ["done", "archived"]) {
  test(`an open card closes in Today when it reaches ${terminal}`, async () => {
    const { page, state } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
    try {
      await openToday(page, /Card open/);
      await page.getByRole("dialog").getByRole("heading", { name: "Card open" }).waitFor();
      asStatus(state, "open", terminal);
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 10000 });
    } finally { await page.close(); }
  });

  test(`an open card closes on its board when it reaches ${terminal}`, async () => {
    const { page, state } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
    try {
      await openBoard(page, "alpha", "Card open");
      await page.getByRole("dialog").getByRole("heading", { name: "Card open" }).waitFor();
      asStatus(state, "open", terminal);
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 10000 });
    } finally { await page.close(); }
  });
}

test("an open card stays open through a nonterminal change", async () => {
  const { page, state, requests } = await open({ cards: [card("open", "/code/alpha", "review", "2026-03-01T10:00:00.000Z")] });
  try {
    await openBoard(page, "alpha", "Card open");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card open" }).waitFor();
    asStatus(state, "open", "running");
    await polled(page, requests);
    await dialog.getByRole("heading", { name: "Card open" }).waitFor();
  } finally { await page.close(); }
});

test("opening a card that is already done or archived keeps it open", async () => {
  const { page, requests } = await open({ cards: [
    card("shipped", "/code/alpha", "done", "2026-03-01T10:00:00.000Z"),
    card("old", "/code/alpha", "archived", "2026-03-01T09:00:00.000Z"),
  ] });
  try {
    await openBoard(page, "alpha", "Card shipped", "Done");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Card shipped" }).waitFor();
    await polled(page, requests);
    await dialog.getByRole("heading", { name: "Card shipped" }).waitFor();
  } finally { await page.close(); }
});

test("sidebar switches between Today and a repository board, and the choice persists", async () => {
  const { page } = await open({ cards: [card("idea", "/code/beta", "triage", "2026-03-02T08:00:00.000Z")] });
  try {
    await page.getByRole("heading", { name: "Today" }).waitFor();
    await page.getByRole("button", { name: "beta", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    await page.getByRole("heading", { name: "beta" }).waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "beta" }).waitFor();
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.getByRole("heading", { name: "Today" }).waitFor();
  } finally { await page.close(); }
});

test("Review cards past their board's threshold are marked stale and listed in Today with their actions", async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
  const { page, requests } = await open({ cards: [
    { ...card("old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), reviewSince: daysAgo(4) },
    { ...card("fresh", "/code/alpha", "review", "2026-03-01T11:00:00.000Z"), reviewSince: daysAgo(1) },
    { ...card("waiting", "/code/beta", "review", "2026-03-01T12:00:00.000Z"), reviewSince: daysAgo(6), reviewWait: "github" },
  ] });
  try {
    await eventually(() => titles(page, "Stale in review"), ["Card waiting", "Card old"]);
    const stale = section(page, "Stale in review");
    const old = stale.getByRole("listitem").filter({ hasText: "Card old" });
    await old.getByText("alpha · 4d in review").waitFor();
    const waiting = stale.getByRole("listitem").filter({ hasText: "Card waiting" });
    assert.equal(await waiting.getByRole("button", { name: "Run again on current main" }).isDisabled(), true, "GitHub still has it");
    await old.getByRole("button", { name: "Run again on current main" }).click();
    await old.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Close without merging" }).click();
    await eventually(() => Promise.resolve(requests.filter(item => item.method === "POST").map(item => [item.path, item.input])), [
      ["/api/boards/board-a/cards/old/start", { currentMain: true }],
      ["/api/boards/board-a/cards/old/close", {}],
    ]);
    await old.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByRole("heading", { name: "Card old" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "alpha", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    const lane = page.locator("section[data-status]");
    await lane.getByText("Card fresh", { exact: true }).waitFor();
    assert.deepEqual(await lane.getByTestId("stale-badge").allInnerTexts(), ["Stale 4d"]);
  } finally { await page.close(); }
});

test("an agent-approved card reads as approved, apart from a hand-off that needs you", async () => {
  const { page } = await open({ cards: [
    card("approved", "/code/alpha", "review", "2026-03-02T10:00:00.000Z", { reviewAction: "agent_approved" }),
    card("handed-off", "/code/alpha", "review", "2026-03-02T11:00:00.000Z", { reviewAction: "needs_you" }),
  ] });
  try {
    await eventually(() => titles(page, "Needs you"), ["Card handed-off"]);
    await eventually(() => titles(page, "Agent approved"), ["Card approved"]);
    assert.match(await page.getByRole("status", { name: "Since your last visit" }).innerText(), /1 need you/i);
    await page.getByRole("button", { name: "alpha", exact: true }).click();
    await page.getByRole("link", { name: "Kanban" }).click();
    const badge = (title: string) => page.locator("section[data-status]").getByRole("button", { name: new RegExp(title) }).getByTestId("activity-badge");
    await expectText(() => badge("Card approved").innerText(), "Agent approved");
    await expectText(() => badge("Card handed-off").innerText(), "Needs you");
    await page.locator("section[data-status]").getByText("Card approved", { exact: true }).click();
    await expectText(() => page.getByTestId("review-action-chip").innerText(), "Agent approved");
    await page.keyboard.press("Escape");
    await page.locator("section[data-status]").getByText("Card handed-off", { exact: true }).click();
    await expectText(() => page.getByTestId("review-action-chip").innerText(), "Needs you");
  } finally { await page.close(); }
});
const expectText = (read: () => Promise<string>, expected: string) => eventually(() => read().then(text => text.trim()), expected);

test("Run again on current main asks first when run starts need confirming; cancelling sends nothing", async () => {
  const reviewSince = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
  const { page, requests } = await open({
    cards: [{ ...card("old", "/code/alpha", "review", "2026-03-01T10:00:00.000Z"), reviewSince }],
    // density is applied in the same callback that stores the settings, so it marks them as loaded.
    settings: { confirmRunStart: true, density: "cozy" },
  });
  try {
    await page.locator("html[data-density=cozy]").waitFor({ state: "attached" });
    const rerun = section(page, "Stale in review").getByRole("button", { name: "Run again on current main" });
    const answer = (accept: boolean) => new Promise<string>(resolve => page.once("dialog", dialog => {
      resolve(dialog.message());
      void (accept ? dialog.accept() : dialog.dismiss());
    }));
    const dismissed = answer(false);
    // A start that skips the question fails here at once, instead of waiting for a dialog that never opens.
    const skipped = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/start")).then(() => "started without asking", () => "");
    await rerun.click();
    assert.match(await Promise.race([dismissed, skipped]), /Start Pi on "Card old" on current main\? This run may use paid model tokens/);
    const accepted = answer(true);
    await rerun.click();
    await accepted;
    const starts = () => Promise.resolve(requests.filter(item => item.method === "POST").map(item => [item.path, item.input]));
    // Only the confirmed click reached the server; the cancelled one would have come first.
    await eventually(starts, [["/api/boards/board-a/cards/old/start", { currentMain: true }]]);
  } finally { await page.close(); }
});
