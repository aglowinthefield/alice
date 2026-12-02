import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";

test("cards made outside the board UI count as new until the board is opened", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-new-cards-"));
  const repo = join(home, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  const { child, url: origin } = await startServer({
    HOME: home,
    TOPIARY_DATA_DIR: join(home, "data"),
  });
  try {
    const url = `${origin}/api`;
    const request = async (path: string, method = "GET", input?: unknown) => {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: input ? { "Content-Type": "application/json" } : undefined,
        body: input ? JSON.stringify(input) : undefined,
      });
      return { status: response.status, data: await response.json() };
    };
    const boardId = (await request("/boards", "POST", { repo })).data
      .id as string;
    const newCards = async () =>
      (
        (await request("/boards")).data as { id: string; newCards: number }[]
      ).find((item) => item.id === boardId)!.newCards;
    assert.equal(await newCards(), 0);

    // A card created through the API (as the CLI, chat and agents do) is new; one the UI sends with origin "ui" is not.
    const outside = (
      await request(`/boards/${boardId}/cards`, "POST", {
        title: "From the CLI",
        body: "",
      })
    ).data.id as string;
    const uiCard = (
      await request(`/boards/${boardId}/cards`, "POST", {
        title: "From the UI",
        body: "",
        origin: "ui",
      })
    ).data.id as string;
    assert.equal(await newCards(), 1);

    // Opening the board returns just the unseen card and clears the count; a repeat visit finds nothing.
    assert.deepEqual(
      (
        await request(`/boards/${boardId}/cards-seen`, "POST", {
          cardIds: [outside, uiCard],
        })
      ).data,
      { cardIds: [outside] },
    );
    assert.equal(await newCards(), 0);
    assert.deepEqual(
      (
        await request(`/boards/${boardId}/cards-seen`, "POST", {
          cardIds: [outside],
        })
      ).data,
      { cardIds: [] },
    );

    // A later outside card counts again.
    const later = (
      await request(`/boards/${boardId}/cards`, "POST", {
        title: "Agent follow-up",
        body: "",
      })
    ).data.id as string;
    assert.equal(await newCards(), 1);
    assert.deepEqual(
      (
        await request(`/boards/${boardId}/cards-seen`, "POST", {
          cardIds: [later],
        })
      ).data,
      { cardIds: [later] },
    );
    assert.equal(
      (await request("/boards/missing/cards-seen", "POST", { cardIds: [] }))
        .status,
      404,
    );
    assert.equal(
      (
        await request(`/boards/${boardId}/cards-seen`, "POST", {
          cardIds: "all",
        })
      ).status,
      400,
    );
  } finally {
    child.kill();
  }
});
