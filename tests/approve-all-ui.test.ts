import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { createServer } from "./vite.js";

const card = (id: string, title: string, updatedAt: string, reviewAction: string) => ({
  id, title, body: "", repo: "/tmp/repo", source: "manual", status: "review", reviewWait: null, reviewAction,
  createdAt: "2026-01-01", updatedAt, turns: 0, turnsIncomplete: 0, attempts: 1,
});
// Listed newest first; Approve all goes oldest first.
const cards = [
  card("third", "Third", "2026-01-03T00:00:00.000Z", "agent_approved"),
  card("second", "Second", "2026-01-02T00:00:00.000Z", "agent_approved"),
  card("first", "First", "2026-01-01T00:00:00.000Z", "agent_approved"),
  card("handed", "Handed off", "2026-01-01T00:00:00.000Z", "needs_you"),
];

/**
 * Opens the board, with `boardFields` over a local board's, and runs `check`. Each card's Approve succeeds, except that
 * the card `conflicting` names answers with a merge conflict; `posted` collects the approve requests in order.
 */
async function onBoard(boardFields: Record<string, unknown>, conflicting: string | null, check: (page: Page, posted: string[]) => Promise<void>) {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const posted: string[] = [];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const approve = path.match(/^\/api\/boards\/board\/cards\/(\w+)\/approve$/);
    if (approve && route.request().method() === "POST") {
      assert.deepEqual(route.request().postDataJSON(), { agentApproved: true });
      const id = approve[1];
      posted.push(id);
      if (id === conflicting) await route.fulfill({ status: 409, json: { error: "Changes conflict with current main", code: "merge_conflict", cardId: id, files: ["second.txt"], details: "" } });
      else await route.fulfill({ json: { ...cards.find(item => item.id === id), status: "done" } });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "local", ...boardFields }],
      "/api/settings": { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": cards,
      "/api/boards/board/conflicts": [],
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: /First/ }).first().waitFor();
    await check(page, posted);
  } finally {
    await browser.close();
    await server.close();
  }
}
/** Confirms Approve all on a local board, with `conflicting` failing to merge, then runs `check` on the report. */
const approveAll = (conflicting: string | null, check: (page: Page, posted: string[]) => Promise<void>) =>
  onBoard({}, conflicting, async (page, posted) => {
    await page.getByRole("region", { name: "Review lane" }).getByRole("button", { name: "Approve 3" }).click();
    const confirm = page.getByRole("dialog", { name: "Approve 3 agent-approved cards?" });
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /Merge 3 agent-approved cards into local main, oldest first: "First", "Second", "Third"\?/);
    assert.doesNotMatch(await confirm.innerText(), /Handed off/, "a card the agent handed to a person is not offered");
    await confirm.getByRole("button", { name: "Approve 3" }).click();
    await check(page, posted);
  });
const listed = (page: Page, dialog: string, region: string) =>
  page.getByRole("dialog", { name: dialog }).getByRole("region", { name: region }).getByRole("listitem").allInnerTexts();

test("Approve all approves card by card and reports which merged and which did not when the second conflicts", async () => {
  await approveAll("second", async (page, posted) => {
    const report = page.getByRole("dialog", { name: 'Approve all stopped at "Second"' });
    await report.waitFor();
    assert.deepEqual(posted, ["first", "second"], "one Approve per card, oldest first, and none after the conflict");
    assert.match(await report.innerText(), /Changes conflict with current main: second\.txt/);
    assert.deepEqual(await listed(page, 'Approve all stopped at "Second"', "Merged into main (1)"), ["First"]);
    assert.deepEqual(await listed(page, 'Approve all stopped at "Second"', "Not merged (2)"), ["Second", "Third"]);
    await report.getByRole("button", { name: "Close" }).click();
    await report.waitFor({ state: "detached" });
  });
});

test("Approve all names every merged card when the whole batch merges", async () => {
  await approveAll(null, async (page, posted) => {
    const report = page.getByRole("dialog", { name: "Approved 3 cards" });
    await report.waitFor();
    assert.deepEqual(posted, ["first", "second", "third"]);
    assert.deepEqual(await listed(page, "Approved 3 cards", "Merged into main (3)"), ["First", "Second", "Third"]);
    assert.equal(await report.getByRole("region", { name: /Not merged/ }).count(), 0);
  });
});

for (const [name, fields] of [
  ["a pull-request board", { integration: "github-pr" }],
  ["a local board whose GitHub main only accepts pull requests", { remoteUrl: "https://github.com/example/repo", githubMainProtected: true, integrationChosen: false }],
] as const) {
  test(`Approve all is not offered on ${name}`, async () => {
    await onBoard(fields, null, async page => {
      assert.equal(await page.getByRole("button", { name: /^Approve \d/ }).count(), 0);
    });
  });
}

test("Approve all is offered on a protected main once Local merge was chosen", async () => {
  await onBoard({ remoteUrl: "https://github.com/example/repo", githubMainProtected: true, integrationChosen: true }, null, async page => {
    await page.getByRole("region", { name: "Review lane" }).getByRole("button", { name: "Approve 3" }).waitFor();
  });
});
