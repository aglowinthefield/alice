import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("after Request changes, the review says whether the next attempt is queued or needs Run again", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const card = { id: "card", title: "Rework", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0,
      reviewWait: null as string | null, startQueued: false, startQueuedForSlot: false };
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/comments": [{ id: "comment", cardId: "card", runId: "run", fingerprint: "a".repeat(64), path: "a.ts", line: 1, fileLine: 1, kind: "add", code: "a", body: "please rename the helper", state: "requested", createdAt: "2026-01-01" }],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
    };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    const note = async (state: Partial<typeof card>) => {
      Object.assign(card, state);
      await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
      await page.getByRole("button", { name: /Rework/ }).click();
      await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
      const text = page.getByTestId("changes-requested-note");
      await text.waitFor();
      return (await text.textContent())?.trim();
    };
    const manualRetry = /did not start\. Run again/;

    const queued = await note({ reviewWait: "rerun_queued", startQueued: true, startQueuedForSlot: true });
    assert.equal(queued, "Changes requested; the next attempt starts when a run slot frees.");
    assert.equal(await page.getByText(manualRetry).count(), 0, "no manual-retry warning while the attempt is queued");
    assert.equal(await page.getByTestId("start-queued-badge").textContent(), "Queued, starts when a run finishes");

    const heldByGitHub = await note({ reviewWait: "github", startQueued: true, startQueuedForSlot: true });
    assert.equal(heldByGitHub, "Changes requested; the next attempt starts once the pull request stops waiting on GitHub and a run slot frees.");
    assert.equal(await page.getByText(manualRetry).count(), 0);

    assert.match(await note({ reviewWait: null, startQueued: false, startQueuedForSlot: false }) ?? "", manualRetry, "nothing queued still asks for Run again");
  } finally { await browser.close(); await server.close(); }
});
