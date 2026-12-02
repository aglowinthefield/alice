import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { createServer } from "./vite.js";

const card = (id: string, status: string, title: string) => ({
  id,
  title,
  body: "",
  repo: "/tmp/repo",
  source: "ui",
  status,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  turns: 0,
  turnsIncomplete: 0,
});

type Create = { title: string; body: string; priority: number; origin: string; triage: boolean; idempotencyKey: string; uploads: string[] };
type Gate = { arrived: () => void; gate: Promise<void> };
const gate = (): Gate & { reached: Promise<void>; release: () => void } => {
  let arrived!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { arrived = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  return { arrived, reached, release, gate: held };
};

/**
 * A stand-in for the server, with boards `board` (repo) and `board2` (other). Files upload to `/uploads` first; a
 * create claims them and, like the real server, a repeated idempotency key returns the card that key already made.
 * `resolve-create` returns a key's card or closes the key, so a later create under it is refused. `log` lists every
 * POST as "METHOD path", and `next` makes the next matching request misbehave.
 */
function fakeServer() {
  const cards = new Map<string, ReturnType<typeof card>>(), byKey = new Map<string, string>(), closedKeys = new Set<string>();
  const posts: (["upload", string] | ["create", Create])[] = [], log: string[] = [];
  const next: { failUpload?: string; holdUpload?: Gate; holdCreate?: Gate; dropCreateReply?: boolean; failCreate?: boolean; dropSettleReply?: boolean } = {};
  const settings = { autoPickup: false };
  const serve = async (route: Route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const [, , action] = path.match(/^\/api\/boards\/(board2?)\/(uploads|cards|resolve-create)$/) ?? [];
    if (request.method() === "POST") log.push(`POST ${path}`);
    if (request.method() === "POST" && action === "uploads") {
      const name = url.searchParams.get("name")!;
      posts.push(["upload", name]);
      if (next.failUpload === name) { delete next.failUpload; return route.fulfill({ status: 500, json: { error: "Disk full" } }); }
      const held = next.holdUpload;
      if (held) { delete next.holdUpload; held.arrived(); await held.gate; }
      // A request the page aborted while it was held can't be answered any more.
      return route.fulfill({ status: 201, json: { id: `upload-${name}` } }).catch(() => {});
    }
    if (request.method() === "POST" && action === "resolve-create") {
      const { idempotencyKey } = request.postDataJSON() as { idempotencyKey: string };
      if (!byKey.has(idempotencyKey)) closedKeys.add(idempotencyKey);
      // The key is closed; only the reply is lost.
      if (next.dropSettleReply) { delete next.dropSettleReply; return route.abort("connectionreset"); }
      return route.fulfill({ json: { card: byKey.has(idempotencyKey) ? cards.get(byKey.get(idempotencyKey)!) : null } });
    }
    if (request.method() === "POST" && action === "cards") {
      const input = request.postDataJSON() as Create;
      posts.push(["create", input]);
      const held = next.holdCreate;
      if (held) { delete next.holdCreate; held.arrived(); await held.gate; }
      if (next.failCreate) { delete next.failCreate; return route.fulfill({ status: 500, json: { error: "Database is locked" } }); }
      if (closedKeys.has(input.idempotencyKey)) return route.fulfill({ status: 409, json: { code: "card_changed", error: "Replaced by an edited draft" } });
      const existing = byKey.get(input.idempotencyKey);
      if (!existing) {
        const id = `card${cards.size + 1}`;
        cards.set(id, card(id, input.triage ? "triage" : "ready", input.title));
        byKey.set(input.idempotencyKey, id);
      }
      // The card is made; only the reply is lost.
      if (next.dropCreateReply) { delete next.dropCreateReply; return route.abort("connectionreset"); }
      return route.fulfill({ status: existing ? 200 : 201, json: cards.get(byKey.get(input.idempotencyKey)!) });
    }
    const data: Record<string, unknown> = {
      "/api/boards": [
        { id: "board", repo: "/tmp/repo", autoPickupEnabled: settings.autoPickup, pickupConcurrency: 1 },
        { id: "board2", repo: "/tmp/other", autoPickupEnabled: settings.autoPickup, pickupConcurrency: 1 },
      ],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/status": { draining: false, activeRuns: 0 },
      "/api/boards/board/cards": [...cards.values()],
    };
    // Everything else (the opened card's runs, history and so on) is empty.
    await route.fulfill({ json: path in data ? data[path] : path.endsWith("/approval") ? { pending: false } : path.endsWith("/push-progress") ? null : [] });
  };
  return { cards, posts, log, next, settings, serve, creates: () => posts.flatMap(post => (post[0] === "create" ? [post[1]] : [])) };
}

async function withBoard(run: (open: () => Promise<Page>, fake: ReturnType<typeof fakeServer>) => Promise<void>) {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser: Browser = await chromium.launch();
  const fake = fakeServer();
  try {
    // A fresh page each time, since the board opens the card a create made.
    await run(async () => {
      const page = await browser.newPage();
      await page.addInitScript(() => localStorage.setItem("topiary-view", "board"));
      await page.route("**/api/**", fake.serve);
      await page.goto(server.resolvedUrls!.local[0]);
      await page.getByRole("button", { name: "repo", exact: true }).click();
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("n");
      await page.getByRole("heading", { name: "New card" }).waitFor();
      return page;
    }, fake);
  } finally {
    await browser.close();
    await server.close();
  }
}

const file = (name: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
const closed = (page: Page) => page.getByRole("heading", { name: "New card" }).waitFor({ state: "detached" });
const createButton = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Create card" });
/** A failed create is reported inside the dialog, where assistive technology can reach it. */
const failed = (page: Page) => page.getByRole("dialog").getByRole("alert").waitFor();
const withoutKey = ({ idempotencyKey: _key, ...rest }: Create) => rest;

test("the new-card dialog starts cards in Ready, offers Triage, and makes a card with files in one keyed create", async () => {
  await withBoard(async (open, fake) => {
    const create = async (title: string, options: { triage?: boolean; files?: string[]; hint: RegExp }) => {
      const page = await open(), dialog = page.getByRole("dialog");
      await dialog.getByPlaceholder("What needs doing?").fill(title);
      if (options.triage) await dialog.getByRole("checkbox", { name: "Start in Triage" }).check();
      if (options.files) await dialog.getByLabel("Attach files").setInputFiles(options.files.map(file));
      assert.match(await hintText(page), options.hint);
      await createButton(page).click();
      await closed(page);
      await page.close();
    };
    await create("Decided", { hint: /starts in Ready\. Creating a card does not start an agent/ });
    await create("Unsure", { triage: true, hint: /waits in Triage until you move it to Ready/ });
    fake.settings.autoPickup = true;
    await create("With files", { files: ["notes.txt"], hint: /auto pickup may start a run on it soon/ });

    const fields = (title: string, triage: boolean, uploads: string[] = []) => ({ title, body: "", priority: 0, origin: "ui", triage, uploads });
    // The file goes up before the card exists, so the card is made whole in Ready and pickup can't start it early.
    assert.deepEqual(fake.posts.map(([kind, value]) => [kind, typeof value === "string" ? value : withoutKey(value)]), [
      ["create", fields("Decided", false)],
      ["create", fields("Unsure", true)],
      ["upload", "notes.txt"],
      ["create", fields("With files", false, ["upload-notes.txt"])],
    ]);
    const keys = fake.creates().map(item => item.idempotencyKey);
    assert.ok(keys.every(key => /^ui:[0-9a-f]{32}$/.test(key)), keys.join());
    assert.equal(new Set(keys).size, 3, "each opening of the dialog has its own key");
    assert.deepEqual([...fake.cards.values()].map(item => item.status), ["ready", "triage", "ready"]);

    // Submitting again while the create is pending, by a second submit in the same task or by Cmd/Ctrl+Enter, sends nothing.
    fake.posts.length = 0;
    const held = gate();
    fake.next.holdCreate = held;
    const page = await open(), title = page.getByRole("dialog").getByPlaceholder("What needs doing?");
    await title.fill("Only once");
    await title.evaluate(element => { const form = element.closest("form")!; form.requestSubmit(); form.requestSubmit(); });
    await held.reached;
    assert.equal(await createButton(page).isDisabled(), true, "Create card is disabled while pending");
    await title.press("Meta+Enter");
    await title.press("Control+Enter");
    held.release();
    await closed(page);
    assert.deepEqual(fake.creates().map(withoutKey), [fields("Only once", false)]);
  });
});

test("Create tried again after a lost reply replays its key and gets the one card the first try made", async () => {
  await withBoard(async (open, fake) => {
    fake.settings.autoPickup = true;
    const page = await open(), dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("What needs doing?").fill("Reply lost");
    await dialog.getByLabel("Attach files").setInputFiles(file("notes.txt"));
    fake.next.dropCreateReply = true;
    await createButton(page).click();
    await failed(page);
    assert.equal(fake.cards.size, 1, "the server made the card before the reply was lost");
    await createButton(page).click();
    await closed(page);
    const [first, retry] = fake.creates();
    assert.deepEqual(retry, first, "the retry repeats the same keyed create, with the file it already uploaded");
    assert.deepEqual(fake.posts.map(([kind]) => kind), ["upload", "create", "create"], "the file went up once");
    assert.deepEqual([...fake.cards.values()].map(item => [item.title, item.status]), [["Reply lost", "ready"]], "one Ready card");
  });
});

test("Create after a lost reply and edits to the draft names the card the first try made and keeps the edits", async () => {
  await withBoard(async (open, fake) => {
    fake.settings.autoPickup = true;
    const page = await open(), dialog = page.getByRole("dialog"), title = dialog.getByPlaceholder("What needs doing?");
    const triage = dialog.getByRole("checkbox", { name: "Start in Triage" });
    await title.fill("Reply lost");
    await dialog.getByLabel("Attach files").setInputFiles(file("notes.txt"));
    fake.next.dropCreateReply = true;
    await createButton(page).click();
    await failed(page);
    // Pickup starts the card meanwhile, and the person changes the title and picks Triage before trying again.
    fake.cards.get("card1")!.status = "running";
    await title.fill("Edited after the lost reply");
    await triage.check();
    await createButton(page).click();
    await dialog.getByRole("status").filter({ hasText: '"Reply lost" was created before your edits and is in Running now.' }).waitFor();
    assert.equal(await title.inputValue(), "Edited after the lost reply", "the dialog stays open with the edits");
    assert.equal(await triage.isChecked(), true);
    assert.equal(await dialog.getByRole("alert").count(), 0, "the lost reply is no longer reported as a failure");
    assert.deepEqual(fake.log, ["POST /api/boards/board/uploads", "POST /api/boards/board/cards", "POST /api/boards/board/resolve-create"], "the edited draft first settled the earlier try, and sent nothing");
    const [first] = fake.creates();
    // Create again makes the edited draft its own card under a new key, with its file uploaded again, since the first
    // card holds the earlier upload.
    await createButton(page).click();
    await closed(page);
    const [, second] = fake.creates();
    assert.notEqual(second.idempotencyKey, first.idempotencyKey);
    assert.deepEqual(withoutKey(second), { title: "Edited after the lost reply", body: "", priority: 0, origin: "ui", triage: true, uploads: ["upload-notes.txt"] });
    assert.deepEqual(fake.posts.map(([kind]) => kind), ["upload", "create", "upload", "create"]);
    assert.deepEqual([...fake.cards.values()].map(item => [item.title, item.status]), [["Reply lost", "running"], ["Edited after the lost reply", "triage"]]);
  });
});

test("a lost settlement reply is settled again on the next Create, even after the draft goes back to its first fields", async () => {
  await withBoard(async (open, fake) => {
    const page = await open(), dialog = page.getByRole("dialog"), title = dialog.getByPlaceholder("What needs doing?");
    await title.fill("First fields");
    fake.next.failCreate = true;
    await createButton(page).click();
    await failed(page);
    await title.fill("Edited fields");
    fake.next.dropSettleReply = true;
    await createButton(page).click();
    await failed(page);
    // Back to the fields the first try sent, whose key the server has closed.
    await title.fill("First fields");
    await createButton(page).click();
    await closed(page);
    assert.deepEqual(fake.log, [
      "POST /api/boards/board/cards",
      "POST /api/boards/board/resolve-create",
      "POST /api/boards/board/resolve-create",
      "POST /api/boards/board/cards",
    ]);
    const [first, retry] = fake.creates();
    assert.notEqual(retry.idempotencyKey, first.idempotencyKey, "the retry uses a fresh key, not the closed one");
    assert.deepEqual([...fake.cards.values()].map(item => item.title), ["First fields"], "one card");
  });
});

test("Create after browser Back changed boards, when the first try made no card, uploads the file to the new board", async () => {
  await withBoard(async (open, fake) => {
    const page = await open(), dialog = page.getByRole("dialog");
    await page.keyboard.press("Escape");
    await closed(page);
    await page.getByRole("button", { name: "other", exact: true }).click();
    await page.keyboard.press("n");
    await dialog.getByPlaceholder("What needs doing?").fill("Moved boards");
    await dialog.getByLabel("Attach files").setInputFiles(file("notes.txt"));
    fake.next.failCreate = true;
    await createButton(page).click();
    await failed(page);
    // Back returns to the first board with the dialog and its file still open.
    await page.goBack();
    await dialog.getByText("Work in /tmp/repo.").waitFor();
    await createButton(page).click();
    await closed(page);
    assert.deepEqual(fake.log, [
      "POST /api/boards/board2/uploads",
      "POST /api/boards/board2/cards",
      // Settled on the board the failed try went to, before any file goes to the new board.
      "POST /api/boards/board2/resolve-create",
      "POST /api/boards/board/uploads",
      "POST /api/boards/board/cards",
    ]);
    const [failedTry, retry] = fake.creates();
    assert.notEqual(retry.idempotencyKey, failedTry.idempotencyKey);
    assert.deepEqual([...fake.cards.values()].map(item => item.title), ["Moved boards"]);
  });
});

test("removing a file whose upload failed still makes the card in Ready, with the files that did upload", async () => {
  await withBoard(async (open, fake) => {
    const page = await open(), dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("What needs doing?").fill("One file failed");
    await dialog.getByLabel("Attach files").setInputFiles([file("a.txt"), file("b.txt")]);
    fake.next.failUpload = "b.txt";
    await createButton(page).click();
    await failed(page);
    assert.equal(fake.cards.size, 0, "no card exists while its files are unfinished");
    await dialog.getByRole("button", { name: "Remove b.txt" }).click();
    await createButton(page).click();
    await closed(page);
    assert.deepEqual(fake.posts.map(([kind, value]) => [kind, typeof value === "string" ? value : value.uploads]), [
      ["upload", "a.txt"],
      ["upload", "b.txt"],
      // a.txt is not sent twice, and the removed file is not claimed.
      ["create", ["upload-a.txt"]],
    ]);
    assert.deepEqual([...fake.cards.values()].map(item => item.status), ["ready"]);
  });
});

test("closing the dialog while it is still uploading makes no card and leaves the next dialog alone", async () => {
  await withBoard(async (open, fake) => {
    const page = await open(), dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("What needs doing?").fill("Closed early");
    await dialog.getByLabel("Attach files").setInputFiles(file("big.txt"));
    const held = gate();
    fake.next.holdUpload = held;
    await createButton(page).click();
    await held.reached;
    const aborted = page.waitForEvent("requestfailed", request => request.url().includes("/uploads"));
    await page.keyboard.press("Escape");
    await closed(page);
    await aborted;
    held.release();
    // A different draft in a new dialog: the first submit's end must not close it or create from it.
    await page.keyboard.press("n");
    await page.getByRole("heading", { name: "New card" }).waitFor();
    assert.equal(await dialog.getByPlaceholder("What needs doing?").inputValue(), "", "the new dialog starts empty");
    assert.equal(await dialog.getByRole("alert").count(), 0, "cancelling is not reported as a failure");
    // Nor on the page behind it, which a role query can't see while the dialog is open.
    assert.equal(await page.locator('[role="alert"]').count(), 0);
    await dialog.getByPlaceholder("What needs doing?").fill("Second draft");
    await createButton(page).click();
    await closed(page);
    assert.deepEqual(fake.creates().map(item => [item.title, item.uploads]), [["Second draft", []]], "the closed dialog never created its card");
    assert.deepEqual([...fake.cards.values()].map(item => item.title), ["Second draft"]);
  });
});

test("the draft is locked while its upload is in flight, so the card made is the one the dialog shows", async () => {
  await withBoard(async (open, fake) => {
    const page = await open(), dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("What needs doing?").fill("Locked draft");
    await dialog.getByLabel("Attach files").setInputFiles(file("big.txt"));
    const held = gate();
    fake.next.holdUpload = held;
    await createButton(page).click();
    await held.reached;
    const triage = dialog.getByRole("checkbox", { name: "Start in Triage" });
    for (const [name, control] of [
      ["Start in Triage", triage],
      ["the title", dialog.getByPlaceholder("What needs doing?")],
      ["the description", dialog.getByPlaceholder(/Context, acceptance criteria/)],
      ["Attach files", dialog.getByRole("button", { name: "Attach files" })],
      ["Remove big.txt", dialog.getByRole("button", { name: "Remove big.txt" })],
    ] as const) assert.equal(await control.isDisabled(), true, `${name} is locked while submitting`);
    // A forced click on the locked checkbox changes nothing, so the hint keeps matching what will be sent.
    await triage.click({ force: true });
    assert.equal(await triage.isChecked(), false);
    assert.match(await hintText(page), /starts in Ready/);
    held.release();
    await closed(page);
    assert.deepEqual(fake.creates().map(item => [item.title, item.triage]), [["Locked draft", false]]);
    assert.deepEqual([...fake.cards.values()].map(item => item.status), ["ready"]);
  });
});

/** The sentence under the Triage checkbox that says where the card will start. */
async function hintText(page: Page): Promise<string> {
  return page.getByRole("dialog").locator("label:has-text('Start in Triage') + p").innerText();
}
