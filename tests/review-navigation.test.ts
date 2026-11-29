import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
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

test("changed files open their own patches and focus the heading without changing review data", async () => {
  const page = await browser.newPage();
  const fingerprint = "a".repeat(64);
  const files = ["src/first.ts", "src/second.ts", "src/third.ts"];
  const comments = [{ id: "note", cardId: "card", runId: "run", fingerprint, path: files[1], line: 2, fileLine: 1, kind: "add", code: "second", body: "Keep this note", state: "draft", createdAt: "2026-01-01" }];
  const requests: string[] = [];
  await page.route("**/api/**", async route => {
    const { pathname: path, search } = new URL(route.request().url());
    // Keep the query: the open diff polls `/review?fingerprint` every 4s, which is not a reload of the review.
    requests.push(`${route.request().method()} ${path}${search}`);
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": comments,
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/review": { fingerprint, files: files.map((file, index) => ({ path: file, patch: `@@ -0,0 +1 @@\n+${["first", "second", "third"][index]}\n` })) },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    const list = page.getByRole("list").filter({ has: page.getByRole("button", { name: files[1], exact: true }) });
    const patchButton = (index: number) => page.locator(`button[aria-controls="review-file-${index}"]`);
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (3)").waitFor();
    for (const index of [0, 1, 2]) assert.equal(await patchButton(index).getAttribute("aria-expanded"), "true");
    await list.getByRole("button", { name: files[1] }).focus();
    await page.keyboard.press("Enter");
    assert.equal(await patchButton(1).getAttribute("aria-expanded"), "true");
    assert.equal(await patchButton(1).evaluate(element => element === document.activeElement), true);
    assert.equal(await patchButton(1).evaluate(element => { const bounds = element.getBoundingClientRect(); return bounds.top >= 0 && bounds.bottom <= innerHeight; }), true);
    assert.equal(await page.getByText("Keep this note").count(), 2);
    await page.locator("#review-file-1").locator('[data-line][data-line-type="change-addition"]').first().hover();
    await page.locator("#review-file-1 [data-utility-button]").click();
    await page.getByPlaceholder("What should change?").fill("Keep draft text");
    await list.getByRole("button", { name: files[2] }).focus();
    await page.keyboard.press("Space");
    assert.equal(await patchButton(2).getAttribute("aria-expanded"), "true");
    assert.equal(await patchButton(2).evaluate(element => element === document.activeElement), true);
    await list.getByRole("button", { name: files[0] }).click();
    assert.equal(await patchButton(0).getAttribute("aria-expanded"), "true");
    await list.getByRole("button", { name: files[1] }).click();
    assert.equal(await page.getByPlaceholder("What should change?").inputValue(), "Keep draft text");
    await patchButton(1).click();
    assert.equal(await patchButton(1).getAttribute("aria-expanded"), "false");
    await list.getByRole("button", { name: files[1] }).click();
    assert.equal(await patchButton(1).getAttribute("aria-expanded"), "true");
    assert.equal(await patchButton(1).evaluate(element => element === document.activeElement), true);
    assert.deepEqual(requests.filter(request => !request.startsWith("GET ")), []);
    assert.equal(requests.filter(request => request.endsWith("/review")).length, 1);
  } finally { await page.close(); }
});

test("the gutter + button comments on the hovered diff row and the layout choice persists", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const fingerprint = "b".repeat(64);
  const posted: unknown[] = [];
  const patch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n";
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "POST" && path.endsWith("/comments")) {
      posted.push(route.request().postDataJSON());
      await route.fulfill({ status: 201, json: { id: "new", cardId: "card", runId: "run", fingerprint, path: "src/app.ts", line: 7, fileLine: 2, kind: "add", code: "const b = 3;", body: "Why 3?", state: "draft", createdAt: "2026-01-01" } });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "side", theme: "dark" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "src/app.ts", patch }] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByRole("button", { name: /src\/app\.ts.*1 added, 1 removed/ }).waitFor();
    const added = page.locator('[data-line][data-line-type="change-addition"]');
    await added.hover();
    await page.locator("[data-utility-button]").click();
    assert.equal(await page.getByText("Comment on src/app.ts:2").count(), 1);
    await page.getByPlaceholder("What should change?").fill("Why 3?");
    await page.getByRole("button", { name: "Add comment" }).click();
    await page.getByPlaceholder("What should change?").waitFor({ state: "detached" });
    assert.deepEqual(posted, [{ fingerprint, path: "src/app.ts", line: 7, body: "Why 3?" }]);
    assert.equal(await page.locator("[data-unified]").count(), 1);
    await page.getByRole("radio", { name: "split" }).click();
    await page.locator("[data-additions]").waitFor();
    // The reload reopens the card this tab had open.
    await page.reload();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.locator("[data-additions]").waitFor();
    assert.equal(await page.getByRole("radio", { name: "split" }).getAttribute("aria-checked"), "true");
  } finally { await page.close(); }
});

test("the diff theme picker repaints the patch and the choice persists", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const fingerprint = "c".repeat(64);
  const patch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n";
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "side", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "src/app.ts", patch }] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  const background = () => page.locator("pre").first().evaluate(element => getComputedStyle(element).backgroundColor);
  const solarized = () => page.waitForFunction(() => {
    const host = [...document.querySelectorAll("*")].find(element => element.shadowRoot?.querySelector("pre"));
    const pre = host?.shadowRoot?.querySelector("pre");
    return pre && getComputedStyle(pre).backgroundColor === "rgb(0, 43, 54)";
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.locator('[data-line-type="change-addition"]').first().waitFor();
    const picker = page.getByRole("combobox", { name: "Diff theme" });
    assert.equal(await picker.inputValue(), "topiary");
    const topiary = await background();
    await picker.selectOption({ label: "Solarized" });
    // solarized-dark's editor background, since Default is a dark Topiary palette.
    await solarized();
    assert.notEqual(topiary, "rgb(0, 43, 54)");
    await page.reload();
    // The reload reopens the card this tab had open.
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.locator('[data-line-type="change-addition"]').first().waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Diff theme" }).inputValue(), "solarized");
    await solarized();
  } finally { await page.close(); }
});

test("Run again is unavailable while agent review is running and returns when it ends", async () => {
  const page = await browser.newPage();
  let reviewState: "running" | "needs_human" = "running";
  let starts = 0;
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/start")) { starts++; await route.fulfill({ status: 500, json: { error: "Unexpected start" } }); return; }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [{ cardId: "card", runId: "run", state: reviewState, details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: null }],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    const runAgain = page.getByRole("button", { name: "Run again" });
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Agent review: checking").waitFor();
    assert.equal(await runAgain.isDisabled(), true);
    reviewState = "needs_human";
    await page.getByText("Agent review: needs you").waitFor();
    assert.equal(await runAgain.isEnabled(), true);
    assert.equal(starts, 0);
  } finally { await page.close(); }
});

test("a request failure remains visible after closing card details", async () => {
  const page = await browser.newPage();
  let resolveStart!: () => void;
  const started = new Promise<void>(resolve => { resolveStart = resolve; });
  let finishStart!: () => void;
  const response = new Promise<void>(resolve => { finishStart = resolve; });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/start")) {
      resolveStart();
      await response;
      await route.fulfill({ status: 409, json: { error: "The worktree changed before start" } });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
      "/api/boards/board/cards": [{ id: "ready", title: "Ready card", body: "", repo: "/tmp/repo", source: "manual", status: "ready", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/ready/runs": [],
      "/api/boards/board/cards/ready/approval": { pending: false },
      "/api/boards/board/cards/ready/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/ready/push-progress": null,
      "/api/boards/board/cards/ready/history": [],
      "/api/boards/board/cards/ready/comments": [],
      "/api/boards/board/cards/ready/auto-review": [],
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Ready card/ }).click();
    await page.getByRole("button", { name: "Start Pi run" }).click();
    await started;
    await page.getByRole("button", { name: "Close", exact: true }).click();
    finishStart();
    await page.getByRole("alert").filter({ hasText: "The worktree changed before start" }).waitFor();
  } finally { finishStart(); await page.close(); }
});

test("the side panel switches cards without leaking the previous card's review or attempts", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const cards = [
      { id: "review", title: "Review card", status: "review" },
      { id: "ready", title: "Ready card", status: "ready" },
    ].map(card => ({ ...card, body: "", repo: "/tmp/repo", source: "manual", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0 }));
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "side", theme: "dark" },
      "/api/boards/board/cards": cards,
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/review/runs": [{ id: "run", attempt: 1, status: "review", output: "Old output", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/review/approval": { pending: false },
      "/api/boards/board/cards/review/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/review/push-progress": null,
      "/api/boards/board/cards/review/history": [],
      "/api/boards/board/cards/review/comments": [],
      "/api/boards/board/cards/review/auto-review": [],
      "/api/boards/board/cards/review/review": { fingerprint: "a".repeat(64), files: [{ path: "src/old.ts", patch: "@@ -0,0 +1 @@\n+old\n" }] },
      "/api/boards/board/cards/ready/runs": [],
      "/api/boards/board/cards/ready/approval": { pending: false },
      "/api/boards/board/cards/ready/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/ready/push-progress": null,
      "/api/boards/board/cards/ready/history": [],
      "/api/boards/board/cards/ready/comments": [],
      "/api/boards/board/cards/ready/auto-review": [],
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (1)").waitFor();
    await page.getByRole("tab", { name: /^Attempts/ }).click();
    await page.getByText("Old output").waitFor();
    await page.getByRole("button", { name: /Ready card/ }).click();
    await page.getByRole("heading", { name: "Ready card" }).waitFor();
    assert.equal(await page.getByText("Old output").count(), 0);
    assert.equal(await page.getByRole("heading", { name: "Review diff" }).count(), 0);
    // Fewer lanes leave the Review tile no room to scroll out from under the side panel, so click it directly.
    await page.getByRole("button", { name: /Review card/ }).evaluate((tile) => (tile as HTMLElement).click());
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (1)").waitFor();
    await page.getByRole("heading", { name: "Review card" }).click();
    assert.equal(await page.getByRole("dialog").count(), 1, "clicking inside keeps the rail open");
    await page.locator("main").click({ position: { x: 40, y: 130 } });
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  } finally { await page.close(); }
});

test("the reviewer's checks for a person show as checkboxes whose ticks persist on the run", async () => {
  const page = await browser.newPage();
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "Agent requested human review: screens need a look", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify(["Open the card in dark mode", "Open the card in light mode"]), humanChecksTicked: "", humanChecksRevision: 4 };
  const older = { ...job, runId: "old", humanChecks: JSON.stringify(["Check the old build"]), humanChecksTicked: "" };
  const ticks: unknown[] = [];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/human-checks")) {
      const tick = route.request().postDataJSON() as Tick;
      ticks.push(tick);
      await route.fulfill({ json: saveLikeServer(job, tick) });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [
        { id: "run", attempt: 2, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-02", finishedAt: "2026-01-02", startedBy: "manual" },
        { id: "old", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" },
      ],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [job, older],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    const checks = page.getByRole("group", { name: "Checks for you" });
    const dark = checks.getByRole("checkbox", { name: "Open the card in dark mode" });
    const light = checks.getByRole("checkbox", { name: "Open the card in light mode" });
    await dark.waitFor();
    assert.equal(await dark.isChecked(), false);
    assert.equal(await dark.isEnabled(), true);
    await checks.getByText("0 of 2 done").waitFor();
    await light.check();
    await checks.getByText("1 of 2 done").waitFor();
    assert.deepEqual(ticks, [{ runId: "run", revision: 4, index: 1, ticked: true }], "a tick names the checklist it was made on");
    // A reload reads the ticks back from the run.
    await page.reload();
    await page.getByRole("group", { name: "Checks for you" }).getByRole("checkbox", { name: "Open the card in light mode" }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: "Open the card in light mode" }).first().isChecked(), true);
    // The Reviews tab, where Approve also sits, can tick the latest run's checks; an older attempt's list only shows.
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    const history = page.getByRole("checkbox", { name: "Open the card in light mode" });
    await history.waitFor();
    assert.equal(await history.isChecked(), true);
    await history.uncheck();
    await page.getByText("0 of 2 done").waitFor();
    assert.deepEqual(ticks.at(-1), { runId: "run", revision: 5, index: 1, ticked: false }, "the second save names the revision the first returned");
    assert.equal(await page.getByRole("checkbox", { name: "Check the old build" }).isDisabled(), true);
  } finally { await page.close(); }
});

test("a review without checks shows no checklist", async () => {
  const page = await browser.newPage();
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      // A job from before the field existed has no humanChecks at all.
      "/api/boards/board/cards/card/auto-review": [{ cardId: "card", runId: "run", state: "needs_human", details: "Agent requested human review: look", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01", changes: "" }],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Agent review: needs you").waitFor();
    assert.equal(await page.getByRole("group", { name: "Checks for you" }).count(), 0);
  } finally { await page.close(); }
});


type Tick = { runId: string; revision: number; index: number; ticked: boolean };
/**
 * Saves a tick on `job` the way the server does: a save must name the current revision, or it is refused with 409,
 * and every save moves the revision on.
 */
function saveLikeServer(job: { humanChecksTicked: string; humanChecksRevision: number }, tick: Tick) {
  if (tick.revision !== job.humanChecksRevision)
    throw Object.assign(new Error("The agent reviewer's checklist changed since you opened it; reload to see the current one"), { status: 409 });
  const ticked = new Set<number>(job.humanChecksTicked ? JSON.parse(job.humanChecksTicked) : []);
  if (tick.ticked) ticked.add(tick.index); else ticked.delete(tick.index);
  job.humanChecksTicked = ticked.size ? JSON.stringify([...ticked].sort((a, b) => a - b)) : "";
  job.humanChecksRevision++;
  return { ...job };
}

/**
 * A Review card whose latest review left `job`'s checks; `onTick` answers each tick save and returns the job, or
 * throws an error whose `status` (400 by default) the save answers with.
 * `onPoll` runs after a poll has read the job and before it answers, so a test can hold a poll with old ticks.
 */
async function checklistCard(page: import("playwright").Page, job: Record<string, unknown>, onTick: (tick: Tick) => Promise<unknown>,
  onPoll?: () => Promise<void>) {
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/human-checks")) {
      try { await route.fulfill({ json: await onTick(route.request().postDataJSON()) }); }
      catch (error) { await route.fulfill({ status: (error as { status?: number }).status ?? 400, json: { error: (error as Error).message } }); }
      return;
    }
    if (path.endsWith("/auto-review") && onPoll) {
      const snapshot = structuredClone(job);
      await onPoll();
      await route.fulfill({ json: [snapshot] });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [job],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  await page.goto(new URL("/board/board", url).href);
  await page.getByRole("button", { name: /Review card/ }).click();
}

test("tick saves reach the server in click order, so a slow check never undoes a later uncheck", async () => {
  const page = await browser.newPage();
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify(["Open it on a phone"]), humanChecksTicked: "", humanChecksRevision: 2 };
  const ticks: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let firstArrived!: () => void, secondSaved!: () => void;
  const first = new Promise<void>(resolve => { firstArrived = resolve; });
  const second = new Promise<void>(resolve => { secondSaved = resolve; });
  try {
    await checklistCard(page, job, async tick => {
      ticks.push(tick);
      // The first save is slow to reach the server; the server applies each save when it gets there.
      if (ticks.length === 1) { firstArrived(); await held; }
      const saved = saveLikeServer(job, tick);
      if (ticks.length === 2) secondSaved();
      return saved;
    });
    const box = page.getByRole("group", { name: "Checks for you" }).getByRole("checkbox", { name: "Open it on a phone" });
    await box.check();
    await first;
    await box.uncheck();
    assert.equal(await box.isChecked(), false, "the uncheck shows at once");
    assert.equal(ticks.length, 1, "the second save waits for the first");
    release();
    await second;
    assert.deepEqual(ticks, [{ runId: "run", revision: 2, index: 0, ticked: true }, { runId: "run", revision: 3, index: 0, ticked: false }], "each save names the revision the last one returned");
    await page.getByRole("group", { name: "Checks for you" }).getByText("0 of 1 done").waitFor();
    assert.equal(await box.isChecked(), false, "the first save's late answer does not tick the box again");
    await page.reload();
    const reloaded = page.getByRole("group", { name: "Checks for you" }).getByRole("checkbox", { name: "Open it on a phone" });
    await reloaded.waitFor();
    assert.equal(await reloaded.isChecked(), false, "the server kept the uncheck");
  } finally { await page.close(); }
});

test("a check with a long URL wraps on a narrow screen and keeps its checkbox in view", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  // One unbroken token: no hyphen, slash or space the browser could break at on its own.
  const link = `https://staging.example.com/settings?session=${"x7Kq9".repeat(28)}`;
  assert.ok(`Open ${link}`.length < 200, "a valid check");
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify([`Open ${link}`]), humanChecksTicked: "", humanChecksRevision: 1 };
  try {
    await checklistCard(page, job, async () => job);
    const group = page.getByRole("group", { name: "Checks for you" });
    const box = group.getByRole("checkbox");
    await box.waitFor();
    const text = group.getByText(link);
    const [boxArea, textArea, fits] = await Promise.all([box.boundingBox(), text.boundingBox(), text.evaluate(element => element.scrollWidth <= element.clientWidth)]);
    assert.ok(boxArea && boxArea.x >= 0 && boxArea.x + boxArea.width <= 360 && boxArea.width > 0, `checkbox in view: ${JSON.stringify(boxArea)}`);
    assert.ok(textArea && textArea.x + textArea.width <= 360, `text inside the screen: ${JSON.stringify(textArea)}`);
    assert.ok(textArea.height > 30, "the URL wraps onto more than one line");
    assert.equal(fits, true, "nothing overflows the label");
  } finally { await page.close(); }
});



/** Resolves after the page has painted twice, so state set by the previous poll is on screen. */
const painted = (page: import("playwright").Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

test("a poll sent before a save finished does not clear the saved tick", async () => {
  const page = await browser.newPage();
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify(["Open it on a phone"]), humanChecksTicked: "", humanChecksRevision: 1 };
  // Polls answer at once until `hold` is set; then each one reads the job and waits for its own release.
  let hold = false;
  const held: { release: () => void }[] = [];
  let arrivedNext: (() => void) | undefined;
  const nextPoll = () => new Promise<void>(resolve => { arrivedNext = resolve; });
  try {
    await checklistCard(page, job, async tick => saveLikeServer(job, tick), async () => {
      if (!hold) return;
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      held.push({ release });
      arrivedNext?.();
      await done;
    });
    const box = page.getByRole("group", { name: "Checks for you" }).getByRole("checkbox", { name: "Open it on a phone" });
    await box.waitFor();
    hold = true;
    await nextPoll(); // This poll has read the job before the tick.
    await box.check();
    await page.getByRole("group", { name: "Checks for you" }).getByText("1 of 1 done").waitFor();
    const following = nextPoll();
    held[0].release(); // The stale poll answers with no ticks after the save was confirmed.
    await following; // The next poll only starts once the stale one has been applied.
    await painted(page);
    assert.equal(await box.isChecked(), true, "the confirmed tick stays checked");
    hold = false;
    held[1].release(); // A poll sent after the save carries the tick.
    await painted(page);
    assert.equal(await box.isChecked(), true);
  } finally { await page.close(); }
});

test("after a failed save, ticking another check does not bring the failed tick back", async () => {
  const page = await browser.newPage();
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify(["Open it on a phone", "Open it on a tablet"]), humanChecksTicked: "", humanChecksRevision: 1 };
  let saves = 0;
  let releaseSecond!: () => void;
  const secondHeld = new Promise<void>(resolve => { releaseSecond = resolve; });
  let secondArrived!: () => void;
  const second = new Promise<void>(resolve => { secondArrived = resolve; });
  try {
    await checklistCard(page, job, async tick => {
      saves++;
      if (saves === 1) throw new Error("Saving failed");
      secondArrived();
      await secondHeld;
      return saveLikeServer(job, tick);
    });
    const group = page.getByRole("group", { name: "Checks for you" });
    const phone = group.getByRole("checkbox", { name: "Open it on a phone" });
    const tablet = group.getByRole("checkbox", { name: "Open it on a tablet" });
    await phone.check({ force: true, noWaitAfter: true }).catch(() => {}); // Its save fails, so the box may flip back.
    await page.getByText("Saving failed").first().waitFor();
    await group.getByText("0 of 2 done").waitFor(); // The list reloaded from the server.
    assert.equal(await phone.isChecked(), false);
    await tablet.check();
    await second;
    assert.equal(await phone.isChecked(), false, "the failed tick stays cleared while the next save runs");
    assert.equal(await tablet.isChecked(), true);
    releaseSecond();
    await group.getByText("1 of 2 done").waitFor();
    assert.equal(await phone.isChecked(), false);
    assert.equal(await tablet.isChecked(), true, "the saved tick stays checked");
  } finally { await page.close(); }
});


test("a save that arrives after a re-review replaced the list is refused and the new list stays unticked", async () => {
  const page = await browser.newPage();
  const job = { cardId: "card", runId: "run", state: "needs_human", details: "", fingerprint: "", startedAt: "2026-01-01", finishedAt: "2026-01-01",
    agent: "", interruptions: 0, requeued: 0, changes: "", humanChecks: JSON.stringify(["Open it on a phone"]), humanChecksTicked: "", humanChecksRevision: 1 };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const saving = new Promise<void>(resolve => { arrived = resolve; });
  const refused: number[] = [];
  try {
    await checklistCard(page, job, async tick => {
      arrived();
      await held; // The save is slow to reach the server.
      try { return saveLikeServer(job, tick); }
      catch (error) { refused.push((error as { status: number }).status); throw error; }
    });
    const group = page.getByRole("group", { name: "Checks for you" });
    await group.getByRole("checkbox", { name: "Open it on a phone" }).check();
    await saving;
    // Meanwhile the run is reviewed again and the new review leaves a different list on the same run.
    Object.assign(job, { humanChecks: JSON.stringify(["Check the iPad layout"]), humanChecksTicked: "", humanChecksRevision: job.humanChecksRevision + 2 });
    const ipad = group.getByRole("checkbox", { name: "Check the iPad layout" });
    await ipad.waitFor(); // A poll with the newer revision replaced the list on screen.
    assert.equal(await ipad.isChecked(), false, "the old click does not tick the new list");
    release();
    await page.getByText(/checklist changed since you opened it/).first().waitFor();
    assert.deepEqual(refused, [409]);
    await group.getByText("0 of 1 done").waitFor();
    assert.equal(await ipad.isChecked(), false);
    assert.equal(await group.getByRole("checkbox", { name: "Open it on a phone" }).count(), 0);
    assert.equal(job.humanChecksTicked, "", "the server kept the new list unticked");
  } finally { await page.close(); }
});

test("cancelling the run confirmation by keyboard returns focus to Start Pi run and starts nothing", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  let starts = 0;
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/start")) { starts++; await route.fulfill({ json: {} }); return; }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: true, cardDetailsLayout: "side", theme: "dark", density: "cozy" },
      "/api/boards/board/cards": [{ id: "ready", title: "Ready card", body: "", repo: "/tmp/repo", source: "manual", status: "ready", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/ready/runs": [],
      "/api/boards/board/cards/ready/approval": { pending: false },
      "/api/boards/board/cards/ready/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/ready/push-progress": null,
      "/api/boards/board/cards/ready/history": [],
      "/api/boards/board/cards/ready/comments": [],
      "/api/boards/board/cards/ready/auto-review": [],
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  try {
    await page.goto(new URL("/board/board/card/ready", url).href);
    // Density is applied in the same callback that stores the settings, so confirmRunStart is loaded once it shows.
    await page.locator("html[data-density=cozy]").waitFor({ state: "attached" });
    const start = page.getByRole("button", { name: "Start Pi run" });
    await start.focus();
    await page.keyboard.press("Enter");
    const confirm = page.getByRole("dialog").filter({ hasText: "Start Pi on this card?" });
    await confirm.waitFor();
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "hidden" });
    await page.waitForFunction(button => button === document.activeElement, await start.elementHandle(), { timeout: 2000 });
    // From the body, this Tab would leave the side panel and close it.
    await page.keyboard.press("Tab");
    assert.equal(await page.getByRole("button", { name: "Start Pi run" }).isVisible(), true);
    assert.equal(starts, 0);
  } finally { await page.close(); }
});
