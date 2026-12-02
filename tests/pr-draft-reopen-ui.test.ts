import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

// An older server's GET …/pr-draft names the diff its draft was started for, so a card opened after a refresh still
// offers to reopen that draft. The current server leaves the field out, and the button opens a new draft.
test("Approve offers to reopen a draft an older server says was started for this diff", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const fingerprint = "a".repeat(64);
    const label = async (draft: Record<string, unknown>) => {
      const page = await browser.newPage();
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        const data: Record<string, unknown> = {
          "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
          "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
          "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "Card body", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
          "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
          "/api/boards/board/cards/card/approval": { pending: false },
          "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
          "/api/boards/board/cards/card/pr-draft": { state: "done", stage: null, stages: [], hooks: null, ...draft },
        };
        await route.fulfill({ json: path in data ? data[path] : [] });
      });
      const lookup = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/pr-draft"));
      await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
      await page.getByRole("button", { name: /Review card/ }).click();
      await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
      await page.getByText("Changed files (1)").waitFor();
      const button = page.getByRole("button", { name: /PR draft|Approve and open PR/ }).first();
      // Read the label once the lookup has answered and React has rendered what it set.
      await lookup;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (draft.fingerprint === fingerprint) await page.getByRole("button", { name: "Reopen PR draft" }).waitFor();
      const text = (await button.textContent())?.trim();
      await page.close();
      return text;
    };
    assert.equal(await label({ fingerprint }), "Reopen PR draft");
    assert.equal(await label({ fingerprint: "b".repeat(64) }), "Approve and open PR", "a draft for another diff is not reopened");
    assert.equal(await label({}), "Approve and open PR", "the current server names no diff");
  } finally { await browser.close(); await server.close(); }
});
