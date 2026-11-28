import { dataDir as defaultDataDir } from "./data-dir.js";
import { Discord } from "./discord.js";
import { readyFlags } from "../src/card-lint.js";
import { command } from "./platform.js";
import { createServer, type ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError, matchRoute, route, routeTable, runRoute } from "./router.js";
import { boardSettingGroup, boardSettings, cardFields, cardIds, chatMessageRule, chatModel, chatView, closeReview, discussionMessage, fingerprint, newCard, newCardDependencies, pullNumber, pullRequestDraft, repoPath, reviewComment, rule, settingsPatch } from "./schemas.js";
import { chmodSync, closeSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { join, extname, isAbsolute, resolve, sep } from "node:path";
<<<<<<< e599c4bd48cd5d0f3c01fdf02f26ed6989957d35
import { Board, type Card } from "./board.js";
=======
import { Board, closeReasons, isCloseReason, parseCardSource, parsePriority, CardChangedError, type Card } from "./board.js";
>>>>>>> c828ce9a2b1a91d316b39a1b74a58b16226f2df4
import { buildStats } from "./stats.js";
import { renderMetrics } from "./metrics.js";
import { turboCacheUsage } from "./turbo-summary.js";
import { PoisonedSessionError, Worker } from "./worker.js";
import { CommitHookError, Integration, IntegrationConflictError, PushHookError } from "./integration.js";
import { OriginMain } from "./origin-main.js";
import { AutoReview, sendBackReason } from "./auto-review.js";
import { AutoPickup } from "./auto-pickup.js";
import { AutoPullRequest } from "./auto-pull-request.js";
import { discuss, discussionPrompt } from "./discuss.js";
import { Chats, writeTopic } from "./chat.js";
import { chatImagePath, publishChatImages, rasterType } from "./chat-images.js";
import { draftPullRequest } from "./pr-draft.js";
import { Readiness } from "./readiness.js";
import { StagedUploads } from "./staged-uploads.js";
import { attachmentPath, attachmentsPrompt, removeAttachmentFiles, removeCardAttachmentFiles, safeFileName, storeUpload, sweepOrphanAttachments } from "./attachments.js";

import { PullRequestFeed } from "./pull-request-feed.js";
import { cardHistory } from "./card-history.js";
import { GitHub, GitHubSync, boardGithubRepo, detectGithubIntegration } from "./github.js";
import { acquireLock } from "./lock.js";
import { parseDiff } from "../src/diff-lines.js";
import { parseModelList, piModelArgs, validateAgentModels } from "../shared/agent-models.js";
import { LogBuffer } from "./logs.js";
import { Updates, installScript, promoteStagedUi } from "./updates.js";
import { PushNotifications, pushSubscription } from "./push.js";
import { Telemetry, doctorCheck, errorType, runOutcome } from "./telemetry.js";

// The Logs view reads this process's console output from here.
const logs = new LogBuffer();
logs.captureConsole();

const dataDir = defaultDataDir();
logs.persist(join(dataDir, "logs", "alice.log"));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
chmodSync(dataDir, 0o700);
// Exclusive ownership of the local board; a lock left by a dead server is taken over.
const lockPath = join(dataDir, "server.lock");
const lock = acquireLock(lockPath);
if (promoteStagedUi(process.cwd())) console.log("Serving the UI built by the last update.");
let board: Board;
try { board = new Board(join(dataDir, "alice.sqlite")); board.recoverInterruptedRuns(); board.recoverAutoReviews(); sweepOrphanAttachments(dataDir, board.allAttachmentKeys()); }
catch (error) { closeSync(lock); unlinkSync(lockPath); throw error; }
const piBin = process.env.ALICE_PI_BIN ?? "pi";
const staged = new StagedUploads(join(dataDir, "attachments", "uploads"));
// An upload nobody claims within a day was abandoned (its dialog closed). This frees its disk without waiting for a restart.
setInterval(() => staged.expire(), 3_600_000).unref();
/** Cards whose discussion reply is being written; one at a time per card. */
const discussing = new Set<string>();
// Worktrunk hooks run in new card worktrees when `wt` is installed. Set ALICE_WT_BIN="" to turn them off.
const port = Number(process.env.ALICE_PORT ?? 4317);
const bindHost = process.env.ALICE_HOST || "127.0.0.1";
// The chat agent drives the board through alice, so it needs an address this server answers on.
const cliHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
const chats = new Chats(board, {
  piBin, sessionDir: join(dataDir, "chat-sessions"), cli: `node ${join(import.meta.dirname, "..", "scripts", "alice.mjs")}`,
  env: { ...process.env, ALICE_URL: `http://${cliHost.includes(":") ? `[${cliHost}]` : cliHost}:${port}`, ALICE_ALLOW_REMOTE: "1" },
  topic: (repoBoard, message) => writeTopic(piBin, repoBoard.repo, piModelArgs(board.agentModelFor(repoBoard.repo, "draft")), message),
});
// Work agents save screenshots and other evidence as card attachments through the CLI, which finds this server through its environment.
const worker = new Worker(board, dataDir, piBin, process.env.ALICE_WT_BIN ?? "wt", {
  cli: join(import.meta.dirname, "..", "scripts", "alice.mjs"),
  env: { ALICE_URL: `http://${cliHost.includes(":") ? `[${cliHost}]` : cliHost}:${port}`, ALICE_ALLOW_REMOTE: "1" },
});
const integration = new Integration(board, dataDir);
// github-pr boards: the PR draft and the repository's hooks run when a run reaches Review, so Approve only pushes.
const readiness = new Readiness(board, integration, {
  draft: (card, run, onProgress) => {
    const patch = integration.review(card).files.map(file => `File: ${file.path}\n${file.patch}`).join("\n");
    return draftPullRequest({ card, run, worktree: run.worktree!, patch, piBin, models: piModelArgs(board.agentModelFor(card.repo, "draft")), onProgress });
  },
  sendBack: (card, error) => sendBackHookFailure(card, error),
});
/** Approve's push on a github-pr board: skips the pre-push hook for a commit that passed it at Review. */
const openPullRequest = (card: Card, fingerprint: string, draft?: { title: string; body: string }, pushedBy?: "operator" | "ci-fix" | "agent-review" | "auto-pull-request", handoff?: string) =>
  integration.openPullRequest(card, fingerprint, github, draft, pushedBy, () => readiness.passedCommit(card.id), handoff);
board.onRun((event, run) => {
  if (event === "started") readiness.cancel(run.cardId);
  if (event === "finished" && run.worktree && board.boardForRepo(board.getCard(run.cardId)?.repo ?? "")?.sharedCaches.includes("turbo")) {
    const usage = turboCacheUsage(run.worktree, Date.parse(run.startedAt));
    if (usage) board.recordCacheUsage(run.id, usage);
  }
  const card = event === "finished" && run.status === "review" ? board.getCard(run.cardId) : undefined;
  if (card) integration.recordChangedFiles(card);
  if (card) setImmediate(() => readiness.prepare(board.getCard(card.id) ?? card));
});
// Review cards whose readiness a restart interrupted, or that reached Review before Alice prepared it.
setImmediate(() => { for (const card of board.listCards().filter(item => item.status === "review")) readiness.prepare(card); });
// Runs that reached Review before the count was kept; one at a time so a big backlog does not hold the server up.
void (async () => {
  for (const card of board.listCards().filter(item => item.status === "review" && board.listRuns(item.id)[0]?.changedFiles === null)) {
    integration.recordChangedFiles(card);
    await new Promise(resolve => setImmediate(resolve));
  }
})();
/** Drafts a pull request title and body like the Approve dialog does. Takes minutes; callers recheck the card afterwards. */
async function draftForPullRequest(card: Card, fingerprint: string, lead: string): Promise<{ title: string; body: string }> {
  const run = board.listRuns(card.id)[0];
  if (!run?.worktree || integration.reviewFingerprint(card) !== fingerprint) throw new Error("Work changed before the pull request could be drafted");
  const draft = await readiness.draft(card);
  if (draft.problem) throw new Error(`${lead}: ${draft.problem}. Use Approve and open PR`);
  return draft;
}
async function pushDrafted(card: Card, fingerprint: string, draft: { title: string; body: string }, pushedBy: "agent-review" | "auto-pull-request", handoff?: string): Promise<Card> {
  const opened = await sendBackRefusedPush(card, () => openPullRequest(card, fingerprint, draft, pushedBy, handoff));
  void githubSync.syncBoard(board.boardForRepo(card.repo)!.id);
  return opened;
}
// On a github-pr board an agent approval opens the PR (drafted like the Approve dialog's), and the card waits on GitHub.
const autoReview = new AutoReview(board, integration, piBin, card => worker.start(card, "manual", sendBackReason),
  async (card, fingerprint) => {
    const draft = await draftForPullRequest(card, fingerprint, "Agent approved, but the pull request draft needs a person");
    // Drafting can take minutes; turning auto-review off meanwhile still stops the push, and a link to an external PR does too.
    const fresh = board.getCard(card.id);
    if (!board.boardForRepo(card.repo)?.autoReviewEnabled) throw new Error("Auto-review was disabled or its settings changed");
    if (!fresh || fresh.status !== "review" || fresh.prOverrideUrl) throw new Error("The card changed or was linked to a pull request during drafting");
    return pushDrafted(fresh, fingerprint, draft, "agent-review");
  });
// A github-pr board can open each card's pull request as soon as its run reaches Review. With auto-review on, it waits
// for the agent reviewer and then opens a draft for a card the reviewer left to a person.
const autoPullRequest = new AutoPullRequest(board, card => integration.reviewFingerprint(card),
  (card, fingerprint) => draftForPullRequest(card, fingerprint, "The pull request draft needs a person"),
  (card, fingerprint, draft, handoff) => pushDrafted(card, fingerprint, draft, "auto-pull-request", handoff));
// Local boards: whether each Done card's merge is on origin/main, read from the last fetch.
const originMain = new OriginMain(board);
const autoPickup = new AutoPickup(board, worker);
// Only a hosted server (npm start) updates itself. Under the dev supervisor the checkout is someone's working copy.
// What this process is running: package.json's version plus the commit it started on (null outside a git checkout).
const version = (() => {
  let packageVersion = "unknown", commit: string | null = null, date: string | null = null;
  try { packageVersion = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version ?? packageVersion; } catch { /* keep unknown */ }
  try { [commit, date] = execFileSync("git", ["-C", process.cwd(), "log", "-1", "--format=%h%x09%cI"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\t"); } catch { /* not a checkout */ }
  return { version: packageVersion, commit, date };
})();
// Usage telemetry is off unless ALICE_TELEMETRY_ENDPOINT is set and the operator turns it on in Settings. See docs/telemetry.md.
const telemetry = new Telemetry({ endpoint: process.env.ALICE_TELEMETRY_ENDPOINT, enabled: () => board.getSettings().telemetryEnabled, dataDir, version: version.version });
board.onRun((event, run) => {
  if (event === "started") { telemetry.count("alice.runs.started"); return; }
  const outcome = runOutcome(run);
  if (outcome) telemetry.count(outcome);
});
integration.onDelivered = kind => telemetry.count(kind === "merge" ? "alice.merges" : "alice.pull_requests.opened");
const updates = process.send ? null : new Updates(process.cwd(), installScript(process.cwd()), () => startDrain(() => shutdown("SIGTERM")));
let updateTimer: NodeJS.Timeout | undefined;
// Browser notifications through Web Push, for browsers that turned them on in Settings. See server/push.ts.
const push = new PushNotifications(board, board.sqlite, dataDir);
// github-pr boards: `gh` resolves from PATH unless ALICE_GH_BIN names it. ALICE_GITHUB_SYNC_MS sets the per-board interval.
const github = new GitHub(process.env.ALICE_GH_BIN || "gh");
const pullFeed = new PullRequestFeed(board, github);
const githubSync = new GitHubSync(board, dataDir, github, process.env.ALICE_WT_BIN ?? "wt", Number(process.env.ALICE_GITHUB_SYNC_MS) || 60_000,
  card => worker.start(card, "manual", board.getCiFeedback(card.id)?.source === "comment" ? "to make the changes requested on the pull request" : "to fix failing CI on the pull request"),
  card => sendBackRefusedPush(card, () => openPullRequest(card, integration.reviewFingerprint(card), undefined, "ci-fix")));
githubSync.onMerged = cardId => integration.updateDependents(cardId);
/** The machine-wide agent limit in force and how many agents run now, for Settings and the CLI. */
const agentSlots = () => { const { limit, active } = board.machineCapacity(); return { activeAgentsLimit: limit, activeAgents: active }; };
// Posts a message to a Discord channel when a run finishes. The webhook comes from Settings, or ALICE_DISCORD_WEBHOOK_URL when Settings has none.
new Discord(board, () => board.getSettings().discordWebhookUrl || process.env.ALICE_DISCORD_WEBHOOK_URL);
/**
 * Runs a push. When the repository's pre-push hook refuses it, the hook's output goes back to the card's coding agent
 * as a new run, like failed CI, and the card (now running) is returned. At the run limit the output waits for a free
 * slot, and the push error says so. If the run cannot start for another reason, the push error stands.
 */
async function sendBackRefusedPush(card: Card, push: () => Promise<Card>): Promise<Card> {
  try {
    const pushed = await push();
    // Pushed after all (the operator fixed it by hand, say): an earlier refusal still waiting for a slot is stale.
    const waiting = board.getCiFeedback(card.id)?.source;
    if (waiting === "push" || waiting === "commit") board.clearCiFeedback(card.id);
    return pushed;
  }
  catch (error) {
    if (!(error instanceof PushHookError)) throw error;
    let started: boolean;
    try { started = sendBackHookFailure(card, error); }
    catch (startError) {
      throw new Error(`${error.message}\n\nAlice could not send it back to the agent: ${startError instanceof Error ? startError.message : String(startError)}`);
    }
    if (!started) {
      board.noteCard(card.id, "The pre-push hook refused the push. Its output goes to the agent once a run can start (the repository is at its run limit, or Alice is restarting)");
      throw new Error(`${error.message}\n\nAlice cannot start a run yet (the repository is at its run limit, or Alice is restarting), so it sends this to the agent as soon as one can start.`);
    }
    return board.getCard(card.id)!;
  }
}
/** Keeps a refused hook's output for the card's next run and starts it; false when no run can start yet. */
function sendBackHookFailure(card: Card, error: PushHookError | CommitHookError): boolean {
  return error instanceof PushHookError ? worker.sendBackHookFailure(card, "push", error.sha, error.output) : worker.sendBackHookFailure(card, "commit", "", error.output);
}
// Remote hosting: ALICE_HOST sets the bind address; ALICE_ALLOWED_HOSTS lists extra hostnames (no port) accepted in Host and Origin.
const extraHosts = (process.env.ALICE_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
// Listing models can take seconds (Pi may refresh provider catalogs), so successes are cached
// and concurrent requests share one child. Failures are not cached; the UI just offers no suggestions.
let modelCache: { models: string[]; at: number } | undefined, modelRequest: Promise<{ models: string[]; error?: string }> | undefined;
function listModels(): Promise<{ models: string[]; error?: string }> {
  if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return Promise.resolve({ models: modelCache.models });
  return modelRequest ??= new Promise<{ models: string[]; error?: string }>(resolve => {
    execFile(...command(piBin, ["--list-models"]), { timeout: 20_000, maxBuffer: 4_000_000, encoding: "utf8" }, (error, stdout) => {
      modelRequest = undefined;
      if (error) { resolve({ models: [], error: `Could not list Pi models: ${error.killed ? "timed out" : error.message.split("\n")[0].slice(0, 300)}` }); return; }
      modelCache = { models: parseModelList(stdout), at: Date.now() };
      resolve({ models: modelCache.models });
    });
  });
}
/** Every error response is counted here, once: a caught exception by its class name, an explicit one by its status. */
function send(res: ServerResponse, status: number, payload: unknown, errorClass?: string) {
  if (status >= 400) telemetry.count("alice.server.errors", { "error.type": errorClass ?? `Http${status}` });
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(payload));
}
<<<<<<< e599c4bd48cd5d0f3c01fdf02f26ed6989957d35
=======
async function body(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new Error("Expected JSON");
  let text = "";
  for await (const chunk of req) { text += chunk; if (text.length > 32_000) throw new Error("Request too large"); }
  return JSON.parse(text || "{}") as Record<string, unknown>;
}
/** Like body, but an empty request (no body, no Content-Type) reads as {}, for actions whose fields are all optional. */
async function optionalBody(req: IncomingMessage) {
  let text = "";
  for await (const chunk of req) { text += chunk; if (text.length > 32_000) throw new Error("Request too large"); }
  if (!text.trim()) return {} as Record<string, unknown>;
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new Error("Expected JSON");
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>) {
  const title = value.title, description = value.body;
  if (typeof title !== "string" || !title.trim() || title.length > 200 || typeof description !== "string" || description.length > 16000) throw new Error("Title and description are required");
  // Omitted priority keeps the card's current one on edit and means Normal on create.
  return { title: title.trim(), body: description, ...("priority" in value ? { priority: parsePriority(value.priority) } : {}) };
}
/** A change sent with `from: "triage"` applies only while the card is still in Triage (a follow-up decided in review). */
function fromStatus(value: unknown) {
  if (value === undefined) return undefined;
  if (value !== "triage") throw new Error("from must be triage");
  return value;
}
/** The title and body an edit was based on, sent as `checked`; see Board.updateCard. */
function checkedText(value: unknown) {
  if (value === undefined) return undefined;
  const { title, body } = (value ?? {}) as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string") throw new Error("checked must hold the title and body you checked");
  return { title, body };
}
function idempotencyKey(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("Idempotency key must be 1 to 200 characters");
  return value;
}
/** The file name (?name=) and media type (Content-Type) of a raw upload. */
function uploadMeta(req: IncomingMessage) {
  const name = new URL(req.url ?? "/", "http://localhost").searchParams.get("name") ?? "";
  if (!name.trim() || name.length > 255) throw new Error("Name the file with ?name= (up to 255 characters)");
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) throw new Error("Content-Type must be a media type such as image/png");
  return { name: safeFileName(name), type };
}
function uploadIds(value: unknown) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50 || !value.every(id => typeof id === "string")) throw new Error("uploads must be an array of upload IDs");
  return value as string[];
}
function dependencyIds(value: unknown) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50 || !value.every(id => typeof id === "string" && /^[\w-]+$/.test(id))) throw new Error("dependsOn must be an array of card IDs");
  return value as string[];
}
>>>>>>> c828ce9a2b1a91d316b39a1b74a58b16226f2df4
function repoRoot(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Repository path is required");
  const input = value.trim();
  const path = input === "~" ? homedir() : /^~[\\/]/.test(input) ? join(homedir(), input.slice(2)) : input;
  if (!isAbsolute(path)) throw new Error("Repository path must be absolute or start with ~/");
  let root: string;
  try {
    root = realpathSync.native(path);
    const gitRoot = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (realpathSync.native(gitRoot) !== root) throw new Error("Not a Git repository root");
  } catch { throw new Error(`Repository path is not an existing Git repository root: ${input}`); }
  return root;
}
function extraOrigin(origin: string): boolean {
  try { const u = new URL(origin); return (u.protocol === "http:" || u.protocol === "https:") && extraHosts.includes(u.hostname.toLowerCase()); } catch { return false; }
}
/** The board a route names, or 404. */
function boardOf(id: string) {
  const item = board.getBoard(id);
  if (!item) throw new HttpError(404, "Board not found");
  return item;
}
/** The card a route names on its board, or 404. A card's attachments, comments and dependencies answer the card's 404 for a missing board too. */
function cardOf(params: { board: string; card: string }, boardMissing = "Board not found") {
  const repoBoard = board.getBoard(params.board), item = board.getCard(params.card);
  if (!repoBoard) throw new HttpError(404, boardMissing);
  if (!item || item.repo !== repoBoard.repo) throw new HttpError(404, "Card not found on this board");
  return { repoBoard, item };
}
function chatOf(params: { board: string; chat: string }) {
  const repoBoard = boardOf(params.board), chat = board.getChat(params.chat);
  if (!chat || chat.boardId !== repoBoard.id) throw new HttpError(404, "Chat not found on this board");
  return { repoBoard, chat };
}
function attachmentOf(params: { board: string; card: string; attachment: string }) {
  const { item } = cardOf(params, "Card not found on this board"), attachment = board.getAttachment(item.id, params.attachment);
  if (!attachment) throw new HttpError(404, "Attachment not found");
  return attachment;
}
/** Title, body and an optional priority, as a card create or edit takes them. */
function cardInput({ title, body: text, priority }: z.output<typeof cardFields>) {
  return { title, body: text, ...(priority !== undefined ? { priority } : {}) };
}

// Every API route, one entry each: method, path, request schema and handler. A path that matches no entry answers 404.
const routes = routeTable([
  // Prometheus metrics for the operator's own monitoring; off unless ALICE_METRICS=1. See docs/metrics.md.
  route("GET", "/metrics", { disabled: () => process.env.ALICE_METRICS === "1" ? undefined : "Metrics are off. Set ALICE_METRICS=1 to serve them." }, ({ res }) => {
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderMetrics(board.statsInput(), { runs: worker.activeCount, reviews: autoReview.activeCount, pullRequests: autoPullRequest.activeCount }, version.version));
  }),
  route("GET", "/api/status", {}, ({ res }) => {
    // The cards behind the runs still going, so the update notice can say what it is waiting for.
    const cardIds = new Set<string>();
    if (draining.on) {
      for (const runId of worker.activeRunIds) { const run = board.getRun(runId); if (run) cardIds.add(run.cardId); }
      for (const cardId of autoReview.activeCardIds) cardIds.add(cardId);
    }
    const cards = [...cardIds].flatMap(id => { const card = board.getCard(id); return card ? [{ id: card.id, title: card.title, repo: card.repo }] : []; });
    send(res, 200, { hostname: hostname().split(".")[0], ...agentSlots(), draining: draining.on, activeRuns: worker.activeCount + autoReview.activeCount + autoPullRequest.activeCount, cards, updates: updates?.state ?? null, ...version });
  }),
  route("GET", "/api/push/key", {}, ({ res }) => send(res, 200, { publicKey: push.publicKey() })),
  route("POST", "/api/push/subscriptions", { body: pushSubscription }, async ({ res, body }) => { push.subscribe(await body()); send(res, 201, { ok: true }); }),
  route("DELETE", "/api/push/subscriptions", { body: z.object({ endpoint: z.string(rule("endpoint is required")) }) }, async ({ res, body }) => { push.unsubscribe((await body()).endpoint); send(res, 200, { ok: true }); }),
  route("POST", "/api/update", {}, ({ res }) => {
    if (!updates) throw new Error("Only a server started with npm start installs updates");
    void updates.apply();
    send(res, 202, updates.state);
  }),
  route("GET", "/api/logs", {}, ({ res, query }) => {
    const after = Number(query.get("after") ?? 0);
    if (!Number.isInteger(after) || after < 0) throw new Error("after must be a whole number");
    send(res, 200, { startedAt: logs.startedAt, entries: logs.since(after) });
  }),
  // telemetryAvailable is false without an endpoint, and then the UI hides the toggle.
  route("GET", "/api/settings", {}, ({ res }) => send(res, 200, { ...board.getSettings(), telemetryAvailable: telemetry.available, ...agentSlots() })),
  route("PATCH", "/api/settings", { body: settingsPatch }, async ({ res, body }) => {
    const input = await body();
    // Turning it off forgets what was gathered, so turning it on again starts from zero.
    if (input.telemetryEnabled === false) telemetry.discard();
    if (input.telemetryEnabled === true && !telemetry.available) throw new Error("Telemetry needs ALICE_TELEMETRY_ENDPOINT to be set");
    // validateAgentModels fills the phases the request left out, as Board stores every phase.
    const { agentModels, ...rest } = input;
    send(res, 200, { ...board.updateSettings({ ...rest, agentModels: agentModels && validateAgentModels(agentModels) }), telemetryAvailable: telemetry.available, ...agentSlots() });
  }),
  // `alice doctor` runs in another process, so it reports its failed check names here. Unknown names are ignored.
  route("POST", "/api/telemetry/doctor", { body: z.object({ checks: z.unknown().optional() }) }, async ({ res, body }) => {
    const { checks } = await body();
    if (Array.isArray(checks)) for (const name of checks.slice(0, 50)) { const check = doctorCheck(name); if (check) telemetry.count("alice.doctor.failures", { "doctor.check": check }); }
    send(res, 202, { ok: true });
  }),
  route("GET", "/api/models", {}, async ({ res }) => send(res, 200, await listModels())),
  route("GET", "/api/path-suggestions", {}, ({ res, query }) => {
    const input = query.get("path") ?? "";
    if (input.length > 1024) throw new Error("Path is too long");
    if (!/^(\/|~[\\/]|[A-Za-z]:[\\/])/.test(input)) { send(res, 200, []); return; }
    const slash = Math.max(input.lastIndexOf("/"), process.platform === "win32" ? input.lastIndexOf("\\") : -1);
    const separator = input[slash];
    const parent = input.slice(0, slash + 1);
    const prefix = input.slice(slash + 1);
    const directory = /^~[\\/]/.test(parent) ? join(homedir(), parent.slice(2)) : parent;
    let suggestions: string[] = [];
    try {
      suggestions = readdirSync(directory, { withFileTypes: true })
        .filter(entry => {
          if (!entry.name.startsWith(prefix) || (!prefix.startsWith(".") && entry.name.startsWith("."))) return false;
          if (entry.isDirectory()) return true;
          try { return entry.isSymbolicLink() && statSync(join(directory, entry.name)).isDirectory(); }
          catch { return false; }
        })
        .map(entry => parent + entry.name + separator)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 20);
    } catch { /* Missing or unreadable directories have no suggestions. */ }
    send(res, 200, suggestions);
  }),
  route("GET", "/api/repository-root", {}, ({ res, query }) => send(res, 200, { root: repoRoot(query.get("path")) })),
  route("GET", "/api/boards", {}, ({ res }) => {
    const counts = board.cardCounts(), fresh = board.newCardCounts(), unread = board.chatUnreadCounts(), hotspots = board.conflictHotspots();
    send(res, 200, board.listBoards().map(item => ({ ...item, conflictHotspots: hotspots[item.repo] ?? [], cardCounts: counts[item.repo] ?? {}, newCards: fresh[item.repo] ?? 0, chatUnread: unread[item.id] ?? 0 })));
  }),
  route("POST", "/api/boards", { body: repoPath }, async ({ res, body }) => {
    const root = repoRoot((await body()).repo);
    if (board.listBoards().some(item => item.repo === root)) throw new Error("Repository already has a board");
    const added = board.addRepo(root);
    send(res, 201, (await detectGithubIntegration(board, added.id, github, true)) ?? added);
  }),
  route("GET", "/api/cards", {}, ({ res }) => {
    // Every visible board's cards, for the Today view. Removed boards and archived cards stay out.
    const repos = new Set(board.listBoards().map(item => item.repo));
    send(res, 200, worker.withLive(board.listCards().filter(card => repos.has(card.repo) && card.status !== "archived")));
  }),
  route("GET", "/api/stats", {}, ({ res, query }) => {
    const range = query.get("days") ?? "30";
    const days = range === "all" ? null : Number(range);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error("days must be a whole number from 1 to 3650, or all");
    const repo = query.get("repo");
    const visible = new Set(board.listBoards().map(item => item.repo));
    if (repo && !visible.has(repo)) throw new HttpError(404, "Board not found");
    const input = board.statsInput();
    // Removed boards stay out, like the Today view.
    send(res, 200, buildStats({ runs: input.runs.filter(item => visible.has(item.repo)), reviews: input.reviews.filter(item => visible.has(item.repo)), cards: input.cards.filter(item => visible.has(item.repo)), closes: input.closes.filter(item => visible.has(item.repo)) }, { days, repo }));
  }),
  route("PATCH", "/api/boards/:board", { body: repoPath }, async ({ res, params, body }) => { const item = boardOf(params.board); send(res, 200, board.renameBoard(item.id, repoRoot((await body()).repo))); }),
  route("DELETE", "/api/boards/:board", {}, ({ res, params }) => { board.archiveBoard(boardOf(params.board).id); send(res, 200, { ok: true }); }),
  route("POST", "/api/boards/:board/pull-requests/:number/merge", { params: { number: pullNumber } }, async ({ res, params }) => {
    // Trunk's merge queue is driven by this comment.
    await github.comment(boardGithubRepo(boardOf(params.board)), params.number, "/trunk merge");
    send(res, 200, { ok: true });
  }),
  route("GET", "/api/boards/:board/pull-requests", {}, async ({ res, params }) => {
    const repoBoard = boardOf(params.board);
    // Served from the background feed; only the first view of a repository waits for GitHub.
    const stored = pullFeed.get(repoBoard.id);
    if (!stored) await pullFeed.refresh(repoBoard.id);
    else if (Date.now() - stored.at > 15_000) void pullFeed.refresh(repoBoard.id).catch(() => {});
    const pulls = pullFeed.get(repoBoard.id)?.pulls ?? [];
    // Each PR carries the card it belongs to, so the page can link back to the board.
    const cards = board.listCards(repoBoard.repo).filter(card => card.prNumber && card.status !== "archived");
    send(res, 200, pulls.map(pr => {
      const card = cards.find(item => item.prNumber === pr.number);
      return { ...pr, card: card ? { id: card.id, title: card.title, status: card.status, prChecks: card.prChecks ?? null } : null };
    }));
  }),
  route("POST", "/api/boards/:board/auto-pickup/reset-limit", {}, ({ res, params }) => send(res, 200, board.resetAutoPickupLimit(boardOf(params.board).id))),
  route("POST", "/api/boards/:board/sync", {}, async ({ res, params }) => {
    const repoBoard = boardOf(params.board);
    if (repoBoard.integration !== "github-pr") throw new HttpError(400, "Only pull-request boards sync with GitHub");
    await githubSync.syncBoard(repoBoard.id);
    send(res, 200, board.getBoard(repoBoard.id));
  }),
  route("PATCH", "/api/boards/:board/settings", { body: boardSettings }, async ({ res, params, body }) => {
    // The schema has already checked that the request names one group of settings, complete and unmixed.
    const repoBoard = boardOf(params.board), input = await body();
    switch (boardSettingGroup(input)) {
      // Board checks the icon and color again for its other callers.
      case "appearance": send(res, 200, board.setAppearance(repoBoard.id, input.icon!, input.color!)); return;
      case "agentModels": send(res, 200, board.setAgentModels(repoBoard.id, input.agentModels)); return;
      case "integration": {
        const updated = board.setIntegration(repoBoard.id, input.integration);
        if (updated.integration === "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, updated); return;
      }
      case "remoteUrl": {
        const updated = board.setRemoteUrl(repoBoard.id, input.remoteUrl!);
        // A new GitHub remote picks the integration mode from whether its main only accepts pull requests.
        const detected = updated.githubMainProtected === null ? await detectGithubIntegration(board, updated.id, github, true) : updated;
        if (detected?.integration === "github-pr" && repoBoard.integration !== "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, detected ?? updated); return;
      }
      case "pickup": send(res, 200, board.setAutoPickup(repoBoard.id, input.autoPickupEnabled!, input.pickupConcurrency!, input.pickupDailyLimit, input.pickupCostBudget)); return;
      case "sharedCaches": send(res, 200, board.setSharedCaches(repoBoard.id, input.sharedCaches)); return;
      case "pushMainAfterMerge": send(res, 200, board.setPushMainAfterMerge(repoBoard.id, input.pushMainAfterMerge!)); return;
      case "autoPullRequest":
        if (input.autoPullRequestEnabled && repoBoard.integration !== "github-pr") throw new Error("Automatic pull requests need a board that integrates through GitHub pull requests");
        send(res, 200, board.setAutoPullRequest(repoBoard.id, input.autoPullRequestEnabled!)); return;
      case "diffLimits": send(res, 200, board.setAutoReviewDiffLimits(repoBoard.id, { maxFiles: input.autoReviewMaxFiles, maxPatchChars: input.autoReviewMaxPatchChars })); return;
      case "staleReviewDays": send(res, 200, board.setStaleReviewDays(repoBoard.id, input.staleReviewDays)); return;
      case "limits": send(res, 200, board.setLimitsEnabled(repoBoard.id, input.limitsEnabled!)); return;
      case "autoReviewConcurrency": send(res, 200, board.setAutoReviewConcurrency(repoBoard.id, input.autoReviewConcurrency!)); return;
      // Older clients still send the removed verificationCommand alongside; it is ignored.
      case "autoReview": send(res, 200, board.setAutoReview(repoBoard.id, input.autoReviewEnabled!)); return;
    }
  }),
  // Done cards Alice merged into local main whose work is not on origin/main, offered as "Publish as PR".
  route("GET", "/api/boards/:board/local-merges", {}, async ({ res, params }) => send(res, 200, await integration.localMerges(boardOf(params.board).repo))),
  route("POST", "/api/boards/:board/main/reset", { body: z.object({ tip: z.string(rule("Confirm the local main commit to reset (tip)")).regex(/^[a-f0-9]{40,64}$/, rule("Confirm the local main commit to reset (tip)")) }) }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board), { tip } = await body();
    const main = await integration.resetLocalMain(repoBoard.repo, tip);
    if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
    send(res, 200, { main });
  }),
  // Opening the Kanban view: marks the board's new cards seen and returns their ids for the visit's highlight.
  route("POST", "/api/boards/:board/cards-seen", { body: z.object({ cardIds: cardIds("cardIds must list the loaded card ids").max(5000, rule("cardIds must list the loaded card ids")) }) }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    send(res, 200, { cardIds: board.markCardsSeen(repoBoard.id, (await body()).cardIds) });
  }),
  route("GET", "/api/boards/:board/conflicts", {}, ({ res, params }) => send(res, 200, board.listMergeFailures(boardOf(params.board).repo))),
  route("POST", "/api/boards/:board/conflict-hotspots/dismiss", { body: z.object({ file: z.string(rule("file must name the conflicting file")).min(1, rule("file must name the conflicting file")).max(4096, rule("file must name the conflicting file")) }) }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    board.dismissConflictHotspot(repoBoard.repo, (await body()).file);
    send(res, 200, { ok: true });
  }),
  // Attachments stream as the raw request body (name in ?name=, type in Content-Type), never through JSON.
  route("GET", "/api/boards/:board/cards/:card/attachments", {}, ({ res, params }) => send(res, 200, board.listAttachments(cardOf(params, "Card not found on this board").item.id))),
  route("POST", "/api/boards/:board/cards/:card/attachments", {}, async ({ req, res, params, query }) => {
    const { item: card } = cardOf(params, "Card not found on this board");
    const name = query.get("name") ?? "";
    if (!name.trim() || name.length > 255) throw new Error("Name the file with ?name= (up to 255 characters)");
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) throw new Error("Content-Type must be a media type such as image/png");
    const id = randomUUID(), cleanName = safeFileName(name);
    const size = await storeUpload(req, attachmentPath(dataDir, { cardId: card.id, id, name: cleanName }));
    try { send(res, 201, board.addAttachment({ id, cardId: card.id, name: cleanName, type, size })); }
    catch (error) { removeAttachmentFiles(dataDir, { cardId: card.id, id }); throw error; }
  }),
  route("GET", "/api/boards/:board/cards/:card/attachments/:attachment", {}, ({ res, params }) => {
    const attachment = attachmentOf(params), file = attachmentPath(dataDir, attachment);
    if (!existsSync(file)) throw new HttpError(404, "The attachment's file is missing from disk");
    // Only raster images render inline; anything else (SVG, HTML) downloads so an upload cannot run script on this origin.
    const inline = /^image\/(png|jpeg|gif|webp)$/.test(attachment.type);
    res.writeHead(200, { "Content-Type": inline ? attachment.type : "application/octet-stream", "Content-Length": attachment.size, "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" });
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }),
  route("DELETE", "/api/boards/:board/cards/:card/attachments/:attachment", {}, ({ res, params }) => {
    const attachment = attachmentOf(params);
    board.deleteAttachment(attachment.cardId, attachment.id); removeAttachmentFiles(dataDir, attachment); send(res, 200, { ok: true });
  }),
  route("DELETE", "/api/boards/:board/cards/:card/comments/:comment", {}, ({ res, params }) => { board.deleteReviewComment(cardOf(params, "Card not found on this board").item.id, params.comment); send(res, 200, { ok: true }); }),
  route("DELETE", "/api/boards/:board/cards/:card/dependencies/:dependency", {}, ({ res, params }) => send(res, 200, board.removeDependency(cardOf(params, "Card not found on this board").item.id, params.dependency))),
  route("POST", "/api/boards/:board/cards/:change", { params: { change: z.enum(["archive", "unarchive"]) }, body: z.object({ cardIds: cardIds("cardIds must be an array of card IDs") }) }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    send(res, 200, board.setArchived(repoBoard.repo, (await body()).cardIds, params.change === "archive"));
  }),
  route("POST", "/api/boards/:board/cards/purge-attachments", { body: z.object({ cardIds: cardIds("cardIds must be an array of card IDs") }) }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board);
    const purged = board.purgeAttachments(repoBoard.repo, (await body()).cardIds);
    for (const item of purged) removeCardAttachmentFiles(dataDir, item.cardId);
    send(res, 200, purged);
  }),
  route("GET", "/api/boards/:board/chats/:chat/images/:hash", { params: { hash: z.string().regex(/^[a-f0-9]{64}$/) } }, ({ res, params }) => {
    const chat = board.getChat(params.chat);
    if (!chat || chat.boardId !== params.board || !board.getBoard(params.board)) throw new HttpError(404, "Image not found");
    const file = chatImagePath(join(dataDir, "chat-sessions"), chat.id, params.hash);
    if (!existsSync(file)) throw new HttpError(404, "Image not found");
    const bytes = readFileSync(file), type = rasterType(bytes);
    if (!type) throw new HttpError(404, "Image not found");
    res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=3600" });
    res.end(bytes);
  }),
  route("GET", "/api/boards/:board/chats", {}, ({ res, params }) => send(res, 200, board.listChats(boardOf(params.board).id).map(chat => ({ ...chat, pending: chats.live(chat.id) !== null })))),
  route("POST", "/api/boards/:board/chats", { body: chatModel }, async ({ res, params, body }) => {
    const repoBoard = boardOf(params.board), { model, thinking } = await body();
    send(res, 201, model === undefined && thinking === undefined ? board.createChat(repoBoard.id) : board.createChat(repoBoard.id, "", { model, thinking }));
  }),
  route("GET", "/api/boards/:board/chats/:chat", {}, ({ res, params }) => {
    const { repoBoard, chat } = chatOf(params);
    const publish = (text: string) => publishChatImages(text, join(dataDir, "chat-sessions"), chat.id, repoBoard.id, repoBoard.repo);
    const messages = board.listChatMessages(chat.id).map(message => message.role !== "agent" ? message : ({ ...message, body: publish(message.body), parts: message.parts.map(part => part.type === "text" ? { ...part, text: publish(part.text) } : part) }));
    send(res, 200, { chat, messages, live: chats.live(chat.id) });
  }),
  route("DELETE", "/api/boards/:board/chats/:chat", {}, ({ res, params }) => { chats.delete(chatOf(params).chat.id); send(res, 200, { ok: true }); }),
  route("PATCH", "/api/boards/:board/chats/:chat", { body: chatModel }, async ({ res, params, body }) => {
    const { chat } = chatOf(params), { model, thinking } = await body();
    send(res, 200, board.setChatModel(chat.id, { model, thinking }));
  }),
  route("POST", "/api/boards/:board/chats/:chat/messages", { body: z.object({ message: z.string(chatMessageRule).max(16000, chatMessageRule).refine(value => value.trim() !== "", chatMessageRule) }) }, async ({ res, params, body }) => {
    const { repoBoard, chat } = chatOf(params), { message } = await body();
    send(res, 202, chats.send(repoBoard, chat.id, message.trim()));
  }),
  // Automatic cleanup of an abandoned empty chat; unlike DELETE it refuses when a message was saved or a reply is running.
  route("POST", "/api/boards/:board/chats/:chat/discard", {}, ({ res, params }) => send(res, 200, { discarded: chats.discardIfEmpty(chatOf(params).chat.id) })),
  route("POST", "/api/boards/:board/chats/:chat/stop", {}, ({ res, params }) => { chats.stop(chatOf(params).chat.id); send(res, 200, { ok: true }); }),
  // A browser view says whether the operator is looking at this chat; looking marks it read.
  route("POST", "/api/boards/:board/chats/:chat/view", { body: chatView }, async ({ res, params, body }) => {
    const { chat } = chatOf(params), { viewer, looking, revision } = await body();
    // Only a view with an open event stream counts; a late update from a closed one is ignored, and `known`
    // tells the browser to reconnect.
    send(res, 200, { ok: true, known: chats.view(chat.id, viewer, looking, revision) });
  }),
  // Server-sent events: the live reply as it is written, and each message once saved.
  route("GET", "/api/boards/:board/chats/:chat/events", {}, ({ req, res, params, query }) => {
    const chatId = chatOf(params).chat.id;
    // The stream registers its view (an id per stream) and whether it is looking before the browser sees it open,
    // so a turn finishing right after is judged correctly and the view's later updates are accepted. The view ends
    // with the stream.
    const viewer = query.get("viewer"), viewing = viewer && /^[\w-]{1,64}$/.test(viewer) ? viewer : null;
    const write = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const unsubscribe = chats.subscribe(chatId, write), ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.once("close", () => { unsubscribe(); clearInterval(ping); if (viewing) chats.unview(chatId, viewing); });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
    write({ type: "live", live: chats.live(chatId) });
    if (viewing && !res.destroyed) chats.watch(chatId, viewing, query.get("looking") === "1");
  }),
  route("GET", "/api/boards/:board/cards", {}, ({ res, params }) => { const repoBoard = boardOf(params.board); send(res, 200, worker.withLive(originMain.annotate(repoBoard, board.listCards(repoBoard.repo)))); }),
  route("POST", "/api/boards/:board/cards", { body: newCard, checks: { dependencies: newCardDependencies } }, async ({ res, params, body, check }) => {
    const repoBoard = boardOf(params.board), input = await body(), key = input.idempotencyKey ?? null;
    // A repeated key returns the board's existing card unchanged, whatever its status, before its dependencies are checked.
    const existing = key === null ? undefined : board.getCardByIdempotencyKey(repoBoard.repo, key);
    if (existing) { send(res, 200, existing); return; }
    const { dependsOn } = check("dependencies", input);
    send(res, 201, board.createCard({ ...cardInput(input), repo: repoBoard.repo, idempotencyKey: key, dependsOn: dependsOn ?? [], origin: input.origin === "ui" ? "ui" : "api", source: input.source }));
  }),
  route("PATCH", "/api/boards/:board/cards/:card", { body: cardFields }, async ({ res, params, body }) => {
    const { repoBoard, item } = cardOf(params);
    send(res, 200, board.updateCard(item.id, { ...cardInput(await body()), repo: repoBoard.repo }));
  }),
  route("GET", "/api/boards/:board/cards/:card/runs", {}, ({ res, params }) => send(res, 200, board.listRunsWithKinds(cardOf(params).item.id))),
  route("GET", "/api/boards/:board/cards/:card/auto-review", {}, ({ res, params }) => send(res, 200, board.listAutoReviewJobs(cardOf(params).item.id))),
  route("GET", "/api/boards/:board/cards/:card/history", {}, ({ res, params }) => { const { item } = cardOf(params); send(res, 200, cardHistory(item, board.listCardEvents(item.id), board.listRuns(item.id), board.listAutoReviewJobs(item.id))); }),
  route("GET", "/api/boards/:board/cards/:card/push-progress", {}, ({ res, params }) => send(res, 200, integration.pushProgress(cardOf(params).item.id))),
  route("GET", "/api/boards/:board/cards/:card/approval", {}, ({ res, params }) => send(res, 200, { pending: !!board.getApproval(cardOf(params).item.id) })),
  route("GET", "/api/boards/:board/cards/:card/review", {}, ({ res, params, query }) => {
    const { item } = cardOf(params);
    if (query.has("fingerprint")) { send(res, 200, { fingerprint: integration.reviewFingerprint(item) }); return; }
    const reviewed = integration.review(item);
    const reviewedRun = board.listRuns(item.id)[0];
    if (reviewedRun) board.recordChangedFiles(reviewedRun.id, reviewed.files.length);
    send(res, 200, reviewed);
  }),
  // What the UI shows before a Triage card moves to Ready, for the CLI to print. Advice only: /status never checks it.
  route("GET", "/api/boards/:board/cards/:card/ready-check", {}, ({ res, params }) => send(res, 200, { flags: readyFlags(cardOf(params).item) })),
  route("GET", "/api/boards/:board/cards/:card/dependencies", {}, ({ res, params }) => send(res, 200, board.listDependencies(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/dependencies", { body: z.object({ dependsOn: z.string(rule("dependsOn must be a card ID")).regex(/^[\w-]+$/, rule("dependsOn must be a card ID")) }) }, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    send(res, 200, board.addDependency(item.id, (await body()).dependsOn));
  }),
  route("GET", "/api/boards/:board/cards/:card/discussion", {}, ({ res, params }) => { const { item } = cardOf(params); send(res, 200, { messages: board.listDiscussion(item.id), pending: discussing.has(item.id) }); }),
  route("POST", "/api/boards/:board/cards/:card/discussion", { body: discussionMessage }, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id, { message, attachmentIds } = await body();
    if (discussing.has(id)) throw new Error("The agent is still answering the previous message");
    const history = board.listDiscussion(id), run = board.listRuns(id)[0];
    const saved = board.addDiscussionMessage(id, "user", message.trim(), attachmentIds);
    const files = attachmentsPrompt(dataDir, board.listAttachments(id));
    discussing.add(id);
    void discuss({ prompt: discussionPrompt(item, run, history, message.trim() || "(see the attached files)", files), cwd: run?.worktree ?? item.repo, piBin, models: piModelArgs(board.agentModelFor(item.repo, "work")) })
      .then(reply => board.addDiscussionMessage(id, "agent", reply), error => board.addDiscussionMessage(id, "error", error instanceof Error ? error.message : String(error)))
      .finally(() => discussing.delete(id));
    send(res, 202, saved);
  }),
  route("GET", "/api/boards/:board/cards/:card/comments", {}, ({ res, params }) => send(res, 200, board.listReviewComments(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/comments", { body: reviewComment }, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id, input = await body();
    const diff = integration.review(item);
    if (diff.fingerprint !== input.fingerprint) throw new Error("Work changed since review; refresh the diff before commenting");
    if (input.path === "") { send(res, 201, board.addReviewComment(id, board.listRuns(id)[0].id, diff.fingerprint, "", 0, "context", "", input.body)); return; }
    const line = parseDiff(diff.files.find(file => file.path === input.path)?.patch ?? "")[input.line - 1];
    if (!line || line.kind === "meta") throw new Error("Comment on a code line in the current diff");
    const run = board.listRuns(id)[0];
    send(res, 201, board.addReviewComment(id, run.id, diff.fingerprint, input.path, input.line, line.kind, line.code, input.body, line.newLine ?? line.oldLine ?? null));
  }),
  route("POST", "/api/boards/:board/cards/:card/request-changes", { body: z.object({ fingerprint: fingerprint("Open the review diff before requesting changes") }) }, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id, { fingerprint } = await body();
    if (integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before requesting changes");
    const comments = board.requestChanges(id, board.listRuns(id)[0].id, fingerprint);
    // Start the next attempt now so the feedback reaches Pi without a separate Run again.
    // Same guard as /start: while the pushed PR waits on GitHub, a revision must not run beside it. The comments stay requested for the next run.
    if (item.reviewWait === "github") board.noteCard(id, "Changes are requested, but the pushed pull request is waiting on GitHub, so no new attempt started. Run it again once the checks finish to send Pi your feedback.");
    else if (draining.on) board.queueStart(id);
    else {
      try { worker.start(board.getCard(id)!, "manual", "", undefined, true); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        board.noteCard(id, `Changes are requested, but Alice could not start the new attempt: ${message}. Run it again to send Pi your feedback.`);
      }
    }
    send(res, 200, comments);
  }),
  route("DELETE", "/api/boards/:board/cards/:card/conflict", {}, ({ res, params }) => { board.clearMergeFailure(cardOf(params).item.id); send(res, 200, { ok: true }); }),
  route("POST", "/api/boards/:board/cards/:card/start", { body: z.object({ currentMain: z.boolean(rule("currentMain must be a boolean")).optional() }), bodyWhen: "ifJson" }, async ({ res, params, body }) => {
    const { item } = cardOf(params), id = item.id;
    if (item.reviewWait === "github") throw new Error("Waiting on GitHub CI; run again once the checks finish");
    // During a restart drain, remember the start and replay it once the new server is up.
    // "Run again on current main" (a stale Review card): the run first brings the work up to date with main.
    const { currentMain } = await body();
    if (currentMain && item.status !== "review") throw new Error("Only a Review card can run again on current main");
    if (draining.on && currentMain) throw new Error("Alice is restarting to load code changes; run again on current main after the restart");
    if (draining.on) { board.queueStart(id); send(res, 202, { queued: true, cardId: id }); return; }
    send(res, 202, worker.start(item, "manual", currentMain ? "on current main" : "", undefined, true, !!currentMain));
  }),
  route("DELETE", "/api/boards/:board/cards/:card/start", {}, ({ res, params }) => send(res, 200, { cancelled: board.cancelQueuedStart(cardOf(params).item.id) })),
  route("GET", "/api/boards/:board/cards/:card/pr-draft", {}, ({ res, params }) => { const { progress, hooks } = readiness.status(cardOf(params).item.id); send(res, 200, { ...progress, hooks }); }),
  route("POST", "/api/boards/:board/cards/:card/pr-draft", { body: z.looseObject({}), checks: { github: z.object({ fingerprint: z.string(rule("Work changed since review; refresh the diff before approving")) }) } }, async ({ res, params, body, check }) => {
    const { repoBoard, item } = cardOf(params), input = await body();
    if (repoBoard.integration !== "github-pr") throw new Error("This board merges locally; it opens no pull request");
    // The body is read before the fingerprint is taken, so work that changes while the request arrives is still caught.
    const { fingerprint } = check("github", input);
    if (integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before approving");
    const draft = await readiness.draft(item);
    send(res, 200, { ...draft, hooks: readiness.status(item.id).hooks });
  }),
  route("POST", "/api/boards/:board/cards/:card/approve", { body: z.object({ fingerprint: fingerprint("Open the review diff before approving"), title: z.unknown().optional(), body: z.unknown().optional() }), checks: { pullRequest: pullRequestDraft } }, async ({ res, params, body, check }) => {
    const { repoBoard, item } = cardOf(params), { fingerprint, title, body: prBody } = await body();
    if (repoBoard.integration === "github-pr") {
      // The Approve dialog sends its draft as both fields; with neither, the PR uses the draft Alice prepared.
      const draft = title === undefined && prBody === undefined ? undefined : check("pullRequest", { title, body: prBody });
      const card = await sendBackRefusedPush(item, () => openPullRequest(item, fingerprint, draft));
      void githubSync.syncBoard(repoBoard.id);
      send(res, 200, card); return;
    }
    send(res, 200, integration.approve(item, fingerprint));
  }),
  route("POST", "/api/boards/:board/cards/:card/create-plan", {}, ({ res, params }) => send(res, 201, board.createPlanCards(cardOf(params).item.id))),
  route("POST", "/api/boards/:board/cards/:card/accept-findings", { body: z.object({ fingerprint: fingerprint("Open the review before accepting findings") }) }, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    send(res, 200, integration.acceptFindings(item, (await body()).fingerprint));
  }),
  route("POST", "/api/boards/:board/cards/:card/publish", {}, async ({ res, params }) => {
    const { repoBoard, item } = cardOf(params);
    const result = await integration.publishLocalMerge(item, github);
    void githubSync.syncBoard(repoBoard.id);
    send(res, 200, result);
  }),
  route("PUT", "/api/boards/:board/cards/:card/pull-request", { body: z.object({ url: z.string(rule("url must be a pull request link, or empty to use the alice/<card> branch")) }) }, async ({ res, params, body }) => {
    const { repoBoard, item } = cardOf(params);
    const card = board.setPullRequestOverride(item.id, (await body()).url);
    if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
    send(res, 200, card);
  }),
  route("POST", "/api/boards/:board/cards/:card/withdraw", {}, ({ res, params }) => send(res, 200, integration.withdraw(cardOf(params).item))),
  route("POST", "/api/boards/:board/cards/:card/resolve", { body: z.object({ acknowledged: z.literal(true, rule("Confirm that you inspected the interrupted worktree")) }) }, async ({ res, params, body }) => {
    const { item } = cardOf(params);
    await body();
    send(res, 200, board.resolveInterrupted(item.id));
  }),
  // Both optional: skipping the reason, or sending no body at all, still closes the card.
  route("POST", "/api/boards/:board/cards/:card/close", { body: closeReview, bodyWhen: "ifPresent" }, async ({ res, params, body }) => {
    const { item } = cardOf(params), { reason, note } = await body();
    send(res, 200, board.closeReview(item.id, { reason: reason ?? undefined, note: note ?? undefined }));
  }),
  route("POST", "/api/boards/:board/cards/:card/status", { body: z.object({ status: z.enum(["triage", "ready", "done"], rule("Status must be triage, ready, or done")), withDependencies: z.unknown().optional() }) }, async ({ res, params, body }) => {
    const { item } = cardOf(params), { status, withDependencies } = await body();
    // Drag-to-Ready also brings the Triage cards this one waits on; the reply lists every card that moved, this one first.
    if (withDependencies === true && status === "ready") { send(res, 200, board.moveToReadyWithDependencies(item.id)); return; }
    send(res, 200, board.setStatus(item.id, status));
  }),
  route("POST", "/api/boards/:board/cards/:card/stop", {}, ({ res, params }) => {
    const run = board.listRuns(cardOf(params).item.id)[0];
    if (!run) throw new Error("No run to stop");
    worker.stop(run.id); send(res, 202, { ok: true });
  }),
]);
const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host?.split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "alice.localhost" && !extraHosts.includes(host?.toLowerCase() ?? "")) { send(res, 403, { error: "Local access only" }); return; }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      // The dev proxy preserves the public Host, which can differ from the internal listening port.
      if (origin && !extraOrigin(origin) && ![`http://${req.headers.host}`, "http://127.0.0.1:5173", "http://localhost:5173", `http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://alice.localhost:${port}`].includes(origin)) { send(res, 403, { error: "Origin rejected" }); return; }
    }
<<<<<<< e599c4bd48cd5d0f3c01fdf02f26ed6989957d35
    const matched = matchRoute(routes, req.method, path);
    if (matched) { await runRoute(matched, req, res); return; }
=======
    // Match these paths before checking methods, then reuse the captures in the handlers.
    const pullMergeRoute = path.match(/^\/api\/boards\/([\w-]+)\/pull-requests\/(\d{1,9})\/merge$/);
    const pullsRoute = path.match(/^\/api\/boards\/([\w-]+)\/pull-requests$/);
    const syncRoute = path.match(/^\/api\/boards\/([\w-]+)\/sync$/);
    const localMergesRoute = path.match(/^\/api\/boards\/([\w-]+)\/local-merges$/);
    const mainResetRoute = path.match(/^\/api\/boards\/([\w-]+)\/main\/reset$/);
    const cardRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards(?:\/([\w-]+)(?:\/(start|status|runs|resolve|stop|review|approve|approval|withdraw|conflict|comments|request-changes|auto-review|push-progress|dependencies|(?<pullRequestAction>pull-request|publish|pr-draft)|accept-findings|create-plan|close|discussion|history|ready-check|follow-ups))?)?$/);
    // Prometheus metrics for the operator's own monitoring; off unless ALICE_METRICS=1. See docs/metrics.md.
    if (path === "/metrics" && req.method === "GET") {
      if (process.env.ALICE_METRICS !== "1") { send(res, 404, { error: "Metrics are off. Set ALICE_METRICS=1 to serve them." }); return; }
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
      res.end(renderMetrics(board.statsInput(), { runs: worker.activeCount, reviews: autoReview.activeCount, pullRequests: autoPullRequest.activeCount }, version.version));
      return;
    }
    if (path === "/api/status" && req.method === "GET") {
      // The cards behind the runs still going, so the update notice can say what it is waiting for.
      const cardIds = new Set<string>();
      if (draining.on) {
        for (const runId of worker.activeRunIds) { const run = board.getRun(runId); if (run) cardIds.add(run.cardId); }
        for (const cardId of autoReview.activeCardIds) cardIds.add(cardId);
      }
      const cards = [...cardIds].flatMap(id => { const card = board.getCard(id); return card ? [{ id: card.id, title: card.title, repo: card.repo }] : []; });
      send(res, 200, { hostname: hostname().split(".")[0], ...agentSlots(), draining: draining.on, activeRuns: worker.activeCount + autoReview.activeCount + autoPullRequest.activeCount, cards, updates: updates?.state ?? null, ...version });
      return;
    }
    if (path === "/api/push/key" && req.method === "GET") { send(res, 200, { publicKey: push.publicKey() }); return; }
    if (path === "/api/push/subscriptions" && req.method === "POST") { push.subscribe(await body(req)); send(res, 201, { ok: true }); return; }
    if (path === "/api/push/subscriptions" && req.method === "DELETE") { push.unsubscribe((await body(req)).endpoint); send(res, 200, { ok: true }); return; }
    if (path === "/api/update" && req.method === "POST") {
      if (!updates) throw new Error("Only a server started with npm start installs updates");
      void updates.apply();
      send(res, 202, updates.state); return;
    }
    if (path === "/api/logs" && req.method === "GET") {
      const after = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("after") ?? 0);
      if (!Number.isInteger(after) || after < 0) throw new Error("after must be a whole number");
      send(res, 200, { startedAt: logs.startedAt, entries: logs.since(after) }); return;
    }
    // telemetryAvailable is false without an endpoint, and then the UI hides the toggle.
    if (path === "/api/settings" && req.method === "GET") { send(res, 200, { ...board.getSettings(), telemetryAvailable: telemetry.available, ...agentSlots() }); return; }
    // `alice doctor` runs in another process, so it reports its failed check names here. Unknown names are ignored.
    if (path === "/api/telemetry/doctor" && req.method === "POST") {
      const { checks } = await body(req);
      if (Array.isArray(checks)) for (const name of checks.slice(0, 50)) { const check = doctorCheck(name); if (check) telemetry.count("alice.doctor.failures", { "doctor.check": check }); }
      send(res, 202, { ok: true }); return;
    }
    if (path === "/api/settings" && req.method === "PATCH") {
      const input = await body(req);
      if (!("confirmRunStart" in input) && !("notifyOnReview" in input) && !("cardDetailsLayout" in input) && !("theme" in input) && !("density" in input) && !("showCardModels" in input) && !("agentModels" in input) && !("discordWebhookUrl" in input) && !("telemetryEnabled" in input) && !("maxActiveAgents" in input)) throw new Error("Specify a setting to update");
      if ("confirmRunStart" in input && typeof input.confirmRunStart !== "boolean") throw new Error("confirmRunStart must be a boolean");
      if ("notifyOnReview" in input && typeof input.notifyOnReview !== "boolean") throw new Error("notifyOnReview must be a boolean");
      if ("cardDetailsLayout" in input && input.cardDetailsLayout !== "dialog" && input.cardDetailsLayout !== "side") throw new Error("cardDetailsLayout must be dialog or side");
      if ("theme" in input && !isTheme(input.theme)) throw new Error(`theme must be one of: ${themeNames.join(", ")}`);
      if ("density" in input && input.density !== "compact" && input.density !== "default" && input.density !== "cozy") throw new Error("density must be compact, default, or cozy");
      if ("discordWebhookUrl" in input && (typeof input.discordWebhookUrl !== "string" || (input.discordWebhookUrl !== "" && !isDiscordWebhookUrl(input.discordWebhookUrl)))) throw new Error("discordWebhookUrl must be empty or a https://discord.com/api/webhooks/ URL");
      if ("showCardModels" in input && typeof input.showCardModels !== "boolean") throw new Error("showCardModels must be a boolean");
      if ("telemetryEnabled" in input && typeof input.telemetryEnabled !== "boolean") throw new Error("telemetryEnabled must be a boolean");
      if ("maxActiveAgents" in input && !Number.isSafeInteger(input.maxActiveAgents)) throw new Error("maxActiveAgents must be an integer, 0 for automatic");
      // Turning it off forgets what was gathered, so turning it on again starts from zero.
      if (input.telemetryEnabled === false) telemetry.discard();
      if (input.telemetryEnabled === true && !telemetry.available) throw new Error("Telemetry needs ALICE_TELEMETRY_ENDPOINT to be set");
      send(res, 200, { ...board.updateSettings({
        telemetryEnabled: "telemetryEnabled" in input ? input.telemetryEnabled as boolean : undefined,
        confirmRunStart: "confirmRunStart" in input ? input.confirmRunStart as boolean : undefined,
        notifyOnReview: "notifyOnReview" in input ? input.notifyOnReview as boolean : undefined,
        cardDetailsLayout: "cardDetailsLayout" in input ? input.cardDetailsLayout as "dialog" | "side" : undefined,
        theme: "theme" in input ? input.theme as ThemeName : undefined,
        density: "density" in input ? input.density as "compact" | "default" | "cozy" : undefined,
        showCardModels: "showCardModels" in input ? input.showCardModels as boolean : undefined,
        agentModels: "agentModels" in input ? validateAgentModels(input.agentModels) : undefined,
        discordWebhookUrl: "discordWebhookUrl" in input ? input.discordWebhookUrl as string : undefined,
        maxActiveAgents: "maxActiveAgents" in input ? input.maxActiveAgents as number : undefined,
      }), telemetryAvailable: telemetry.available, ...agentSlots() }); return;
    }
    if (path === "/api/models" && req.method === "GET") { send(res, 200, await listModels()); return; }
    if (path === "/api/path-suggestions" && req.method === "GET") {
      const input = new URL(req.url ?? "/", "http://localhost").searchParams.get("path") ?? "";
      if (input.length > 1024) throw new Error("Path is too long");
      if (!/^(\/|~[\\/]|[A-Za-z]:[\\/])/.test(input)) { send(res, 200, []); return; }
      const slash = Math.max(input.lastIndexOf("/"), process.platform === "win32" ? input.lastIndexOf("\\") : -1);
      const separator = input[slash];
      const parent = input.slice(0, slash + 1);
      const prefix = input.slice(slash + 1);
      const directory = /^~[\\/]/.test(parent) ? join(homedir(), parent.slice(2)) : parent;
      let suggestions: string[] = [];
      try {
        suggestions = readdirSync(directory, { withFileTypes: true })
          .filter(entry => {
            if (!entry.name.startsWith(prefix) || (!prefix.startsWith(".") && entry.name.startsWith("."))) return false;
            if (entry.isDirectory()) return true;
            try { return entry.isSymbolicLink() && statSync(join(directory, entry.name)).isDirectory(); }
            catch { return false; }
          })
          .map(entry => parent + entry.name + separator)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, 20);
      } catch { /* Missing or unreadable directories have no suggestions. */ }
      send(res, 200, suggestions); return;
    }
    if (path === "/api/repository-root" && req.method === "GET") {
      send(res, 200, { root: repoRoot(new URL(req.url ?? "/", "http://localhost").searchParams.get("path")) }); return;
    }
    if (path === "/api/boards" && req.method === "GET") { const counts = board.cardCounts(), fresh = board.newCardCounts(), unread = board.chatUnreadCounts(), hotspots = board.conflictHotspots(); send(res, 200, board.listBoards().map(item => ({ ...item, conflictHotspots: hotspots[item.repo] ?? [], cardCounts: counts[item.repo] ?? {}, newCards: fresh[item.repo] ?? 0, chatUnread: unread[item.id] ?? 0 }))); return; }
    if (path === "/api/cards" && req.method === "GET") {
      // Every visible board's cards, for the Today view. Removed boards and archived cards stay out.
      const repos = new Set(board.listBoards().map(item => item.repo));
      send(res, 200, worker.withLive(board.listCards().filter(card => repos.has(card.repo) && card.status !== "archived"))); return;
    }
    if (path === "/api/stats" && req.method === "GET") {
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      const range = params.get("days") ?? "30";
      const days = range === "all" ? null : Number(range);
      if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error("days must be a whole number from 1 to 3650, or all");
      const repo = params.get("repo");
      const visible = new Set(board.listBoards().map(item => item.repo));
      if (repo && !visible.has(repo)) { send(res, 404, { error: "Board not found" }); return; }
      const input = board.statsInput();
      // Removed boards stay out, like the Today view.
      send(res, 200, buildStats({ runs: input.runs.filter(item => visible.has(item.repo)), reviews: input.reviews.filter(item => visible.has(item.repo)), cards: input.cards.filter(item => visible.has(item.repo)), closes: input.closes.filter(item => visible.has(item.repo)) }, { days, repo })); return;
    }
    if (path === "/api/boards" && req.method === "POST") {
      const root = repoRoot((await body(req)).repo);
      if (board.listBoards().some(item => item.repo === root)) throw new Error("Repository already has a board");
      const added = board.addRepo(root);
      send(res, 201, (await detectGithubIntegration(board, added.id, github, true)) ?? added); return;
    }
    const boardRoute = path.match(/^\/api\/boards\/([\w-]+)$/);
    if (boardRoute) {
      const item = board.getBoard(boardRoute[1]);
      if (!item) { send(res, 404, { error: "Board not found" }); return; }
      if (req.method === "PATCH") { send(res, 200, board.renameBoard(item.id, repoRoot((await body(req)).repo))); return; }
      if (req.method === "DELETE") { board.archiveBoard(item.id); send(res, 200, { ok: true }); return; }
    }
    if (pullMergeRoute && req.method === "POST") {
      const repoBoard = board.getBoard(pullMergeRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      // Trunk's merge queue is driven by this comment.
      await github.comment(boardGithubRepo(repoBoard), Number(pullMergeRoute[2]), "/trunk merge");
      send(res, 200, { ok: true }); return;
    }
    if (pullsRoute && req.method === "GET") {
      const repoBoard = board.getBoard(pullsRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      // Served from the background feed; only the first view of a repository waits for GitHub.
      const stored = pullFeed.get(repoBoard.id);
      if (!stored) await pullFeed.refresh(repoBoard.id);
      else if (Date.now() - stored.at > 15_000) void pullFeed.refresh(repoBoard.id).catch(() => {});
      const pulls = pullFeed.get(repoBoard.id)?.pulls ?? [];
      // Each PR carries the card it belongs to, so the page can link back to the board.
      const cards = board.listCards(repoBoard.repo).filter(card => card.prNumber && card.status !== "archived");
      send(res, 200, pulls.map(pr => {
        const card = cards.find(item => item.prNumber === pr.number);
        return { ...pr, card: card ? { id: card.id, title: card.title, status: card.status, prChecks: card.prChecks ?? null } : null };
      })); return;
    }
    const pickupResetRoute = path.match(/^\/api\/boards\/([\w-]+)\/auto-pickup\/reset-limit$/);
    if (pickupResetRoute && req.method === "POST") {
      const repoBoard = board.getBoard(pickupResetRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      send(res, 200, board.resetAutoPickupLimit(repoBoard.id)); return;
    }
    if (syncRoute && req.method === "POST") {
      const repoBoard = board.getBoard(syncRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      if (repoBoard.integration !== "github-pr") { send(res, 400, { error: "Only pull-request boards sync with GitHub" }); return; }
      await githubSync.syncBoard(repoBoard.id);
      send(res, 200, board.getBoard(repoBoard.id)); return;
    }
    const settingsRoute = path.match(/^\/api\/boards\/([\w-]+)\/settings$/);
    if (settingsRoute && req.method === "PATCH") {
      const repoBoard = board.getBoard(settingsRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const input = await body(req);
      if ("icon" in input || "color" in input) {
        if (Object.keys(input).some(key => key !== "icon" && key !== "color")) throw new Error("Update appearance separately from other board settings");
        if (typeof input.icon !== "string" || typeof input.color !== "string") throw new Error("Specify icon and color together");
        send(res, 200, board.setAppearance(repoBoard.id, input.icon, input.color)); return;
      }
      if ("agentModels" in input) {
        if (Object.keys(input).length !== 1) throw new Error("Update agentModels separately from other board settings");
        send(res, 200, board.setAgentModels(repoBoard.id, input.agentModels)); return;
      }
      if ("integration" in input) {
        if (Object.keys(input).length !== 1) throw new Error("Update integration separately from other board settings");
        const updated = board.setIntegration(repoBoard.id, input.integration);
        if (updated.integration === "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, updated); return;
      }
      if ("remoteUrl" in input) {
        if (Object.keys(input).length !== 1 || typeof input.remoteUrl !== "string") throw new Error("Update remoteUrl as a string, separately from other board settings");
        const updated = board.setRemoteUrl(repoBoard.id, input.remoteUrl);
        // A new GitHub remote picks the integration mode from whether its main only accepts pull requests.
        const detected = updated.githubMainProtected === null ? await detectGithubIntegration(board, updated.id, github, true) : updated;
        if (detected?.integration === "github-pr" && repoBoard.integration !== "github-pr") void githubSync.syncBoard(updated.id);
        send(res, 200, detected ?? updated); return;
      }
      if ("autoPickupEnabled" in input || "pickupConcurrency" in input || "pickupDailyLimit" in input || "pickupCostBudget" in input) {
        if (typeof input.autoPickupEnabled !== "boolean" || !Number.isSafeInteger(input.pickupConcurrency) ||
          ("pickupDailyLimit" in input && !Number.isSafeInteger(input.pickupDailyLimit)) ||
          ("pickupCostBudget" in input && input.pickupCostBudget !== null && typeof input.pickupCostBudget !== "number"))
          throw new Error("Specify autoPickupEnabled and pickupConcurrency together, with an optional integer pickupDailyLimit and an optional pickupCostBudget (USD or null for off)");
        send(res, 200, board.setAutoPickup(repoBoard.id, input.autoPickupEnabled, Number(input.pickupConcurrency),
          "pickupDailyLimit" in input ? Number(input.pickupDailyLimit) : undefined,
          "pickupCostBudget" in input ? input.pickupCostBudget as number | null : undefined)); return;
      }
      if ("sharedCaches" in input) {
        if (Object.keys(input).length !== 1) throw new Error("Update sharedCaches separately from other board settings");
        send(res, 200, board.setSharedCaches(repoBoard.id, input.sharedCaches)); return;
      }
      if ("pushMainAfterMerge" in input) {
        if (Object.keys(input).length !== 1 || typeof input.pushMainAfterMerge !== "boolean") throw new Error("Update pushMainAfterMerge as a boolean, separately from other board settings");
        send(res, 200, board.setPushMainAfterMerge(repoBoard.id, input.pushMainAfterMerge)); return;
      }
      if ("autoPullRequestEnabled" in input) {
        if (Object.keys(input).length !== 1 || typeof input.autoPullRequestEnabled !== "boolean") throw new Error("Update autoPullRequestEnabled as a boolean, separately from other board settings");
        if (input.autoPullRequestEnabled && repoBoard.integration !== "github-pr") throw new Error("Automatic pull requests need a board that integrates through GitHub pull requests");
        send(res, 200, board.setAutoPullRequest(repoBoard.id, input.autoPullRequestEnabled)); return;
      }
      if ("autoReviewMaxFiles" in input || "autoReviewMaxPatchChars" in input) {
        const keys = Object.keys(input);
        if (keys.some(key => key !== "autoReviewMaxFiles" && key !== "autoReviewMaxPatchChars") || [input.autoReviewMaxFiles, input.autoReviewMaxPatchChars].some(value => value !== undefined && !Number.isSafeInteger(value))) throw new Error("Update autoReviewMaxFiles and autoReviewMaxPatchChars as integers (0 for no limit), separately from other board settings");
        send(res, 200, board.setAutoReviewDiffLimits(repoBoard.id, { maxFiles: input.autoReviewMaxFiles as number | undefined, maxPatchChars: input.autoReviewMaxPatchChars as number | undefined })); return;
      }
      if ("staleReviewDays" in input) {
        if (Object.keys(input).length !== 1) throw new Error("Update staleReviewDays separately from other board settings");
        send(res, 200, board.setStaleReviewDays(repoBoard.id, input.staleReviewDays)); return;
      }
      if ("limitsEnabled" in input) {
        if (Object.keys(input).length !== 1 || typeof input.limitsEnabled !== "boolean") throw new Error("Update limitsEnabled as a boolean, separately from other board settings");
        send(res, 200, board.setLimitsEnabled(repoBoard.id, input.limitsEnabled)); return;
      }
      if ("autoReviewConcurrency" in input) {
        if (Object.keys(input).length !== 1 || !Number.isSafeInteger(input.autoReviewConcurrency)) throw new Error("Update autoReviewConcurrency as an integer from 1 to 4, separately from other board settings");
        send(res, 200, board.setAutoReviewConcurrency(repoBoard.id, Number(input.autoReviewConcurrency))); return;
      }
      if ("autoReviewEnabled" in input) {
        // Older clients still send the removed verificationCommand alongside; it is ignored.
        if (Object.keys(input).some(key => key !== "autoReviewEnabled" && key !== "verificationCommand") || typeof input.autoReviewEnabled !== "boolean") throw new Error("Update autoReviewEnabled as a boolean, separately from other board settings");
        send(res, 200, board.setAutoReview(repoBoard.id, input.autoReviewEnabled)); return;
      }
      throw new Error(`Unknown board setting: ${Object.keys(input).join(", ") || "none given"}`);
    }
    // Done cards Alice merged into local main whose work is not on origin/main, offered as "Publish as PR".
    if (localMergesRoute && req.method === "GET") {
      const repoBoard = board.getBoard(localMergesRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      send(res, 200, await integration.localMerges(repoBoard.repo)); return;
    }
    if (mainResetRoute && req.method === "POST") {
      const repoBoard = board.getBoard(mainResetRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const { tip } = await body(req);
      if (typeof tip !== "string" || !/^[a-f0-9]{40,64}$/.test(tip)) throw new Error("Confirm the local main commit to reset (tip)");
      const main = await integration.resetLocalMain(repoBoard.repo, tip);
      if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
      send(res, 200, { main }); return;
    }
    // Opening the Kanban view: marks the board's new cards seen and returns their ids for the visit's highlight.
    const seenRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards-seen$/);
    if (seenRoute && req.method === "POST") {
      if (!board.getBoard(seenRoute[1])) { send(res, 404, { error: "Board not found" }); return; }
      const { cardIds } = await body(req);
      if (!Array.isArray(cardIds) || cardIds.length > 5000 || cardIds.some(item => typeof item !== "string")) { send(res, 400, { error: "cardIds must list the loaded card ids" }); return; }
      send(res, 200, { cardIds: board.markCardsSeen(seenRoute[1], cardIds as string[]) }); return;
    }
    const conflictsRoute = path.match(/^\/api\/boards\/([\w-]+)\/conflicts$/);
    if (conflictsRoute && req.method === "GET") {
      const repoBoard = board.getBoard(conflictsRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      send(res, 200, board.listMergeFailures(repoBoard.repo)); return;
    }
    const hotspotRoute = path.match(/^\/api\/boards\/([\w-]+)\/conflict-hotspots\/dismiss$/);
    if (hotspotRoute && req.method === "POST") {
      const repoBoard = board.getBoard(hotspotRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const { file } = await body(req);
      if (typeof file !== "string" || !file || file.length > 4096) { send(res, 400, { error: "file must name the conflicting file" }); return; }
      board.dismissConflictHotspot(repoBoard.repo, file);
      send(res, 200, { ok: true }); return;
    }
    // Files for a card that doesn't exist yet. The new-card dialog uploads them here, then one create claims them by ID,
    // so the card is made with its files in its lane by a single request that its idempotency key makes safe to repeat.
    const uploadRoute = path.match(/^\/api\/boards\/([\w-]+)\/uploads$/);
    if (uploadRoute && req.method === "POST") {
      const repoBoard = board.getBoard(uploadRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const { name, type } = uploadMeta(req), id = randomUUID();
      const size = await storeUpload(req, staged.path(id, name));
      staged.add({ id, repo: repoBoard.repo, name, type, size });
      send(res, 201, { id, name, type, size }); return;
    }
    // Attachments stream as the raw request body (name in ?name=, type in Content-Type), never through JSON.
    const attachmentRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards\/([\w-]+)\/attachments(?:\/([\w-]+))?$/);
    if (attachmentRoute) {
      const repoBoard = board.getBoard(attachmentRoute[1]), card = board.getCard(attachmentRoute[2]);
      if (!repoBoard || card?.repo !== repoBoard.repo) { send(res, 404, { error: "Card not found on this board" }); return; }
      const attachmentId = attachmentRoute[3];
      if (!attachmentId && req.method === "GET") { send(res, 200, board.listAttachments(card.id)); return; }
      if (!attachmentId && req.method === "POST") {
        const { name: cleanName, type } = uploadMeta(req), id = randomUUID();
        const size = await storeUpload(req, attachmentPath(dataDir, { cardId: card.id, id, name: cleanName }));
        try { send(res, 201, board.addAttachment({ id, cardId: card.id, name: cleanName, type, size })); }
        catch (error) { removeAttachmentFiles(dataDir, { cardId: card.id, id }); throw error; }
        return;
      }
      const attachment = attachmentId ? board.getAttachment(card.id, attachmentId) : undefined;
      if (!attachment) { send(res, 404, { error: "Attachment not found" }); return; }
      if (req.method === "GET") {
        const file = attachmentPath(dataDir, attachment);
        if (!existsSync(file)) { send(res, 404, { error: "The attachment's file is missing from disk" }); return; }
        // Only raster images render inline; anything else (SVG, HTML) downloads so an upload cannot run script on this origin.
        const inline = /^image\/(png|jpeg|gif|webp)$/.test(attachment.type);
        res.writeHead(200, { "Content-Type": inline ? attachment.type : "application/octet-stream", "Content-Length": attachment.size, "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" });
        createReadStream(file).on("error", () => res.destroy()).pipe(res);
        return;
      }
      if (req.method === "DELETE") { board.deleteAttachment(card.id, attachment.id); removeAttachmentFiles(dataDir, attachment); send(res, 200, { ok: true }); return; }
    }
    const commentRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards\/([\w-]+)\/comments\/([\w-]+)$/);
    if (commentRoute && req.method === "DELETE") {
      const repoBoard = board.getBoard(commentRoute[1]), card = board.getCard(commentRoute[2]);
      if (!repoBoard || card?.repo !== repoBoard.repo) { send(res, 404, { error: "Card not found on this board" }); return; }
      board.deleteReviewComment(card.id, commentRoute[3]); send(res, 200, { ok: true }); return;
    }
    const dependencyRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards\/([\w-]+)\/dependencies\/([\w-]+)$/);
    if (dependencyRoute && req.method === "DELETE") {
      const repoBoard = board.getBoard(dependencyRoute[1]), card = board.getCard(dependencyRoute[2]);
      if (!repoBoard || card?.repo !== repoBoard.repo) { send(res, 404, { error: "Card not found on this board" }); return; }
      send(res, 200, board.removeDependency(card.id, dependencyRoute[3])); return;
    }
    const archiveRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards\/(archive|unarchive)$/);
    if (archiveRoute && req.method === "POST") {
      const repoBoard = board.getBoard(archiveRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const { cardIds } = await body(req);
      if (!Array.isArray(cardIds) || !cardIds.every(id => typeof id === "string")) throw new Error("cardIds must be an array of card IDs");
      send(res, 200, board.setArchived(repoBoard.repo, cardIds as string[], archiveRoute[2] === "archive")); return;
    }
    const purgeRoute = path.match(/^\/api\/boards\/([\w-]+)\/cards\/purge-attachments$/);
    if (purgeRoute && req.method === "POST") {
      const repoBoard = board.getBoard(purgeRoute[1]);
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      const { cardIds } = await body(req);
      if (!Array.isArray(cardIds) || !cardIds.every(id => typeof id === "string")) throw new Error("cardIds must be an array of card IDs");
      const purged = board.purgeAttachments(repoBoard.repo, cardIds as string[]);
      for (const item of purged) removeCardAttachmentFiles(dataDir, item.cardId);
      send(res, 200, purged); return;
    }
    const imageRoute = path.match(/^\/api\/boards\/([\w-]+)\/chats\/([\w-]+)\/images\/([a-f0-9]{64})$/);
    if (imageRoute && req.method === "GET") {
      const chat = board.getChat(imageRoute[2]);
      if (!chat || chat.boardId !== imageRoute[1] || !board.getBoard(imageRoute[1])) { send(res, 404, { error: "Image not found" }); return; }
      const file = chatImagePath(join(dataDir, "chat-sessions"), chat.id, imageRoute[3]);
      if (!existsSync(file)) { send(res, 404, { error: "Image not found" }); return; }
      const bytes = readFileSync(file), type = rasterType(bytes);
      if (!type) { send(res, 404, { error: "Image not found" }); return; }
      res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=3600" });
      res.end(bytes); return;
    }
    const chatRoute = path.match(/^\/api\/boards\/([\w-]+)\/chats(?:\/([\w-]+)(?:\/(messages|stop|events|view|discard))?)?$/);
    if (chatRoute) {
      const repoBoard = board.getBoard(chatRoute[1]), chatId = chatRoute[2], action = chatRoute[3];
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      if (!chatId) {
        if (req.method === "GET") { send(res, 200, board.listChats(repoBoard.id).map(chat => ({ ...chat, pending: chats.live(chat.id) !== null }))); return; }
        if (req.method === "POST") {
          const { model, thinking } = await body(req);
          send(res, 201, model === undefined && thinking === undefined ? board.createChat(repoBoard.id) : board.createChat(repoBoard.id, "", { model, thinking })); return;
        }
      } else {
        const chat = board.getChat(chatId);
        if (!chat || chat.boardId !== repoBoard.id) { send(res, 404, { error: "Chat not found on this board" }); return; }
        if (req.method === "GET" && !action) {
          const publish = (text: string) => publishChatImages(text, join(dataDir, "chat-sessions"), chatId, repoBoard.id, repoBoard.repo);
          const messages = board.listChatMessages(chatId).map(message => message.role !== "agent" ? message : ({ ...message, body: publish(message.body), parts: message.parts.map(part => part.type === "text" ? { ...part, text: publish(part.text) } : part) }));
          send(res, 200, { chat, messages, live: chats.live(chatId) }); return;
        }
        if (req.method === "DELETE" && !action) { chats.delete(chatId); send(res, 200, { ok: true }); return; }
        if (req.method === "PATCH" && !action) {
          const { model, thinking } = await body(req);
          send(res, 200, board.setChatModel(chatId, { model, thinking })); return;
        }
        if (req.method === "POST" && action === "messages") {
          const { message } = await body(req);
          if (typeof message !== "string" || !message.trim() || message.length > 16000) throw new Error("Write a message of up to 16000 characters");
          send(res, 202, chats.send(repoBoard, chatId, message.trim())); return;
        }
        // Automatic cleanup of an abandoned empty chat; unlike DELETE it refuses when a message was saved or a reply is running.
        if (req.method === "POST" && action === "discard") { send(res, 200, { discarded: chats.discardIfEmpty(chatId) }); return; }
        if (req.method === "POST" && action === "stop") { chats.stop(chatId); send(res, 200, { ok: true }); return; }
        // A browser view says whether the operator is looking at this chat; looking marks it read.
        if (req.method === "POST" && action === "view") {
          const { viewer, looking, revision } = await body(req);
          if (typeof viewer !== "string" || !/^[\w-]{1,64}$/.test(viewer) || typeof looking !== "boolean" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) throw new Error("Send a viewer id, whether it is looking, and the update's revision");
          // Only a view with an open event stream counts; a late update from a closed one is ignored, and `known`
          // tells the browser to reconnect.
          send(res, 200, { ok: true, known: chats.view(chatId, viewer, looking, revision) }); return;
        }
        // Server-sent events: the live reply as it is written, and each message once saved.
        if (req.method === "GET" && action === "events") {
          // The stream registers its view (an id per stream) and whether it is looking before the browser sees it open,
          // so a turn finishing right after is judged correctly and the view's later updates are accepted. The view ends
          // with the stream.
          const params = new URL(req.url ?? "/", "http://localhost").searchParams, viewer = params.get("viewer");
          const viewing = viewer && /^[\w-]{1,64}$/.test(viewer) ? viewer : null;
          const write = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
          const unsubscribe = chats.subscribe(chatId, write), ping = setInterval(() => res.write(": ping\n\n"), 20_000);
          req.once("close", () => { unsubscribe(); clearInterval(ping); if (viewing) chats.unview(chatId, viewing); });
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
          write({ type: "live", live: chats.live(chatId) });
          if (viewing && !res.destroyed) chats.watch(chatId, viewing, params.get("looking") === "1");
          return;
        }
      }
    }
    if (cardRoute) {
      const repoBoard = board.getBoard(cardRoute[1]), id = cardRoute[2], action = cardRoute[3];
      if (!repoBoard) { send(res, 404, { error: "Board not found" }); return; }
      if (!id) {
        if (req.method === "GET") { send(res, 200, worker.withLive(originMain.annotate(repoBoard, board.listCards(repoBoard.repo)))); return; }
        if (req.method === "POST") {
          const input = await body(req), card = fields(input), key = idempotencyKey(input.idempotencyKey), source = parseCardSource(input.source);
          // A repeated key returns the board's existing card unchanged, whatever its status.
          const existing = key === null ? undefined : board.getCardByIdempotencyKey(repoBoard.repo, key);
          if (existing) { send(res, 200, existing); return; }
          if (input.triage !== undefined && typeof input.triage !== "boolean") throw new Error("triage must be true or false");
          const uploads = staged.take(uploadIds(input.uploads), repoBoard.repo);
          // The files move inside the card's transaction; if the card isn't made they move back for another try.
          send(res, 201, staged.attach(move => board.createCard({ ...card, repo: repoBoard.repo, idempotencyKey: key, dependsOn: dependencyIds(input.dependsOn), origin: input.origin === "ui" ? "ui" : "api", source, triage: input.triage as boolean | undefined,
            inTransaction: made => { for (const upload of uploads) {
              board.addAttachment({ id: upload.id, cardId: made.id, name: upload.name, type: upload.type, size: upload.size });
              move(upload, attachmentPath(dataDir, { cardId: made.id, id: upload.id, name: upload.name }));
            } } }))); return;
        }
      } else {
        const item = board.getCard(id);
        if (!item || item.repo !== repoBoard.repo) { send(res, 404, { error: "Card not found on this board" }); return; }
        if (req.method === "GET" && action === "runs") { send(res, 200, board.listRunsWithKinds(id)); return; }
        if (req.method === "GET" && action === "auto-review") { send(res, 200, board.listAutoReviewJobs(id)); return; }
        if (req.method === "GET" && action === "history") { send(res, 200, cardHistory(item, board.listCardEvents(id), board.listRuns(id), board.listAutoReviewJobs(id))); return; }
        if (req.method === "GET" && action === "push-progress") { send(res, 200, integration.pushProgress(id)); return; }
        if (req.method === "GET" && action === "approval") { send(res, 200, { pending: !!board.getApproval(id) }); return; }
        if (req.method === "GET" && action === "review") {
          if (new URL(req.url ?? "/", "http://localhost").searchParams.has("fingerprint")) { send(res, 200, { fingerprint: integration.reviewFingerprint(item) }); return; }
          const reviewed = integration.review(item);
          const reviewedRun = board.listRuns(id)[0];
          if (reviewedRun) board.recordChangedFiles(reviewedRun.id, reviewed.files.length);
          send(res, 200, reviewed); return;
        }
        // What the UI shows before a Triage card moves to Ready, for the CLI to print. Advice only: /status never checks it.
        if (req.method === "GET" && action === "ready-check") { send(res, 200, { flags: readyFlags(item) }); return; }
        if (req.method === "GET" && action === "dependencies") { send(res, 200, board.listDependencies(id)); return; }
        if (req.method === "POST" && action === "dependencies") {
          const { dependsOn } = await body(req);
          if (typeof dependsOn !== "string" || !/^[\w-]+$/.test(dependsOn)) throw new Error("dependsOn must be a card ID");
          send(res, 200, board.addDependency(id, dependsOn)); return;
        }
        if (req.method === "GET" && action === "discussion") { send(res, 200, { messages: board.listDiscussion(id), pending: discussing.has(id) }); return; }
        if (req.method === "POST" && action === "discussion") {
          const { message, attachmentIds = [] } = await body(req);
          if (!Array.isArray(attachmentIds) || attachmentIds.length > 50 || !attachmentIds.every(value => typeof value === "string" && /^[\w-]+$/.test(value))) throw new Error("attachmentIds must be an array of attachment IDs");
          if (typeof message !== "string" || (!message.trim() && !attachmentIds.length) || message.length > 4000) throw new Error("Write a message of up to 4000 characters, or attach a file");
          if (discussing.has(id)) throw new Error("The agent is still answering the previous message");
          const history = board.listDiscussion(id), run = board.listRuns(id)[0];
          const saved = board.addDiscussionMessage(id, "user", message.trim(), attachmentIds as string[]);
          const files = attachmentsPrompt(dataDir, board.listAttachments(id));
          discussing.add(id);
          void discuss({ prompt: discussionPrompt(item, run, history, message.trim() || "(see the attached files)", files), cwd: run?.worktree ?? item.repo, piBin, models: piModelArgs(board.agentModelFor(item.repo, "work")) })
            .then(reply => board.addDiscussionMessage(id, "agent", reply), error => board.addDiscussionMessage(id, "error", error instanceof Error ? error.message : String(error)))
            .finally(() => discussing.delete(id));
          send(res, 202, saved); return;
        }
        if (req.method === "GET" && action === "comments") { send(res, 200, board.listReviewComments(id)); return; }
        if (req.method === "POST" && action === "comments") {
          const input = await body(req);
          if (typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.fingerprint) ||
            typeof input.path !== "string" || !Number.isSafeInteger(input.line) || typeof input.body !== "string" ||
            !input.body.trim() || input.body.length > 1000) throw new Error("Invalid review comment");
          const diff = integration.review(item);
          if (diff.fingerprint !== input.fingerprint) throw new Error("Work changed since review; refresh the diff before commenting");
          if (input.path === "") { send(res, 201, board.addReviewComment(id, board.listRuns(id)[0].id, diff.fingerprint, "", 0, "context", "", input.body)); return; }
          const line = parseDiff(diff.files.find(file => file.path === input.path)?.patch ?? "")[Number(input.line) - 1];
          if (!line || line.kind === "meta") throw new Error("Comment on a code line in the current diff");
          const run = board.listRuns(id)[0];
          send(res, 201, board.addReviewComment(id, run.id, diff.fingerprint, input.path, Number(input.line), line.kind, line.code, input.body, line.newLine ?? line.oldLine ?? null)); return;
        }
        if (req.method === "POST" && action === "request-changes") {
          const { fingerprint } = await body(req);
          if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Open the review diff before requesting changes");
          if (integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before requesting changes");
          const comments = board.requestChanges(id, board.listRuns(id)[0].id, fingerprint);
          // Start the next attempt now so the feedback reaches Pi without a separate Run again.
          // Same guard as /start: while the pushed PR waits on GitHub, a revision must not run beside it. The comments stay requested for the next run.
          if (item.reviewWait === "github") board.noteCard(id, "Changes are requested, but the pushed pull request is waiting on GitHub, so no new attempt started. Run it again once the checks finish to send Pi your feedback.");
          else if (draining.on) board.queueStart(id);
          else {
            try { worker.start(board.getCard(id)!, "manual", "", undefined, true); }
            catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              board.noteCard(id, `Changes are requested, but Alice could not start the new attempt: ${message}. Run it again to send Pi your feedback.`);
            }
          }
          send(res, 200, comments); return;
        }
        if (req.method === "DELETE" && action === "conflict") { board.clearMergeFailure(id); send(res, 200, { ok: true }); return; }
        if (req.method === "PATCH" && !action) { const input = await body(req); send(res, 200, board.updateCard(id, { ...fields(input), repo: repoBoard.repo, from: fromStatus(input.from), checked: checkedText(input.checked) })); return; }
        if (req.method === "GET" && action === "follow-ups") {
          const runId = new URL(req.url ?? "/", "http://localhost").searchParams.get("runId");
          if (!runId || !board.listRuns(id).some(run => run.id === runId)) throw new Error("runId must name one of this card's runs");
          send(res, 200, board.listFollowUps(repoBoard.repo, runId)); return;
        }
        if (req.method === "POST" && action === "start") {
          if (item.reviewWait === "github") throw new Error("Waiting on GitHub CI; run again once the checks finish");
          // During a restart drain, remember the start and replay it once the new server is up.
          // "Run again on current main" (a stale Review card): the run first brings the work up to date with main.
          const { currentMain } = req.headers["content-type"]?.startsWith("application/json") ? await body(req) : {};
          if (currentMain !== undefined && typeof currentMain !== "boolean") throw new Error("currentMain must be a boolean");
          if (currentMain && item.status !== "review") throw new Error("Only a Review card can run again on current main");
          if (draining.on && currentMain) throw new Error("Alice is restarting to load code changes; run again on current main after the restart");
          if (draining.on) { board.queueStart(id); send(res, 202, { queued: true, cardId: id }); return; }
          send(res, 202, worker.start(item, "manual", currentMain ? "on current main" : "", undefined, true, !!currentMain)); return;
        }
        if (req.method === "POST" && action === "recover") {
          // Same gates as /start, since a recovery is a paid run.
          if (draining.on) throw new Error("Alice is restarting to load code changes; recover this card after the restart");
          send(res, 202, worker.recover(id)); return;
        }
        if (req.method === "DELETE" && action === "start") { send(res, 200, { cancelled: board.cancelQueuedStart(id) }); return; }
        if (req.method === "GET" && action === "pr-draft") { const { progress, hooks } = readiness.status(id); send(res, 200, { ...progress, hooks }); return; }
        if (req.method === "POST" && action === "pr-draft") {
          const { fingerprint } = await body(req);
          if (repoBoard.integration !== "github-pr") throw new Error("This board merges locally; it opens no pull request");
          if (typeof fingerprint !== "string" || integration.reviewFingerprint(item) !== fingerprint) throw new Error("Work changed since review; refresh the diff before approving");
          const draft = await readiness.draft(item);
          send(res, 200, { ...draft, hooks: readiness.status(id).hooks }); return;
        }
        if (req.method === "POST" && action === "approve") {
          const { fingerprint, title, body: prBody } = await body(req);
          if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Open the review diff before approving");
          if (repoBoard.integration === "github-pr") {
            if ((title !== undefined || prBody !== undefined) && (typeof title !== "string" || !title.trim() || title.length > 250 || typeof prBody !== "string" || prBody.length > 20_000))
              throw new Error("Pull request title (up to 250 characters) and body (up to 20,000) are required");
            const card = await sendBackRefusedPush(item, () => openPullRequest(item, fingerprint, typeof title === "string" ? { title, body: prBody as string } : undefined));
            void githubSync.syncBoard(repoBoard.id);
            send(res, 200, card); return;
          }
          send(res, 200, integration.approve(item, fingerprint)); return;
        }
        if (req.method === "POST" && action === "create-plan") { send(res, 201, board.createPlanCards(id)); return; }
        if (req.method === "POST" && action === "accept-findings") {
          const { fingerprint } = await body(req);
          if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Open the review before accepting findings");
          send(res, 200, integration.acceptFindings(item, fingerprint)); return;
        }
        if (req.method === "POST" && action === "publish") {
          const result = await integration.publishLocalMerge(item, github);
          void githubSync.syncBoard(repoBoard.id);
          send(res, 200, result); return;
        }
        if (req.method === "PUT" && action === "pull-request") {
          const { url } = await body(req);
          if (typeof url !== "string") throw new Error("url must be a pull request link, or empty to use the alice/<card> branch");
          const card = board.setPullRequestOverride(id, url);
          if (repoBoard.integration === "github-pr") void githubSync.syncBoard(repoBoard.id);
          send(res, 200, card); return;
        }
        if (req.method === "POST" && action === "withdraw") { send(res, 200, integration.withdraw(item)); return; }
        if (req.method === "POST" && action === "resolve") {
          if ((await body(req)).acknowledged !== true) throw new Error("Confirm that you inspected the interrupted worktree");
          send(res, 200, board.resolveInterrupted(id)); return;
        }
        if (req.method === "POST" && action === "close") {
          // Both optional: skipping the reason, or sending no body at all, still closes the card.
          const { reason, note, from } = await optionalBody(req);
          if (reason != null && !isCloseReason(reason)) throw new Error(`reason must be one of ${closeReasons.join(", ")}`);
          if (note != null && (typeof note !== "string" || note.length > 500)) throw new Error("note must be text of at most 500 characters");
          if (typeof note === "string" && note.trim() && reason == null) throw new Error("A note needs a reason; use reason other for free text");
          send(res, 200, board.closeReview(id, { reason: isCloseReason(reason) ? reason : undefined, note: typeof note === "string" ? note : undefined, from: fromStatus(from) })); return;
        }
        if (req.method === "POST" && action === "status") {
          const { status, withDependencies, from } = await body(req);
          if (status !== "triage" && status !== "ready" && status !== "done") throw new Error("Status must be triage, ready, or done");
          // Drag-to-Ready also brings the Triage cards this one waits on; the reply lists every card that moved, this one first.
          if (withDependencies === true && status === "ready" && from === undefined) { send(res, 200, board.moveToReadyWithDependencies(id)); return; }
          send(res, 200, board.setStatus(id, status, undefined, fromStatus(from))); return;
        }
        if (req.method === "POST" && action === "stop") {
          const run = board.listRuns(id)[0];
          if (!run) throw new Error("No run to stop");
          worker.stop(run.id); send(res, 202, { ok: true }); return;
        }
      }
    }
>>>>>>> c828ce9a2b1a91d316b39a1b74a58b16226f2df4
    if (path.startsWith("/api/")) { send(res, 404, { error: "Not found" }); return; }
    if (req.method !== "GET") { send(res, 405, { error: "Method not allowed" }); return; }
    // Dev runs the UI on Vite (5173); a built dist here goes stale and looks like the app. Serve it only on request.
    if (process.env.ALICE_SERVE_UI !== "1") { send(res, 404, { error: "This is the Alice API. Open the UI on http://127.0.0.1:5173, or set ALICE_SERVE_UI=1 to serve the built dist here." }); return; }
    const dist = resolve("dist");
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    const target = file.startsWith(dist + sep) && existsSync(file) ? file : join(dist, "index.html");
    if (!existsSync(target)) { send(res, 404, { error: "Run npm run dev or npm run build" }); return; }
    const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    res.writeHead(200, { "Content-Type": mime[extname(target)] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(readFileSync(target));
  } catch (error) {
    if (error instanceof HttpError) {
      if (!error.issues) { send(res, error.status, { error: error.message }); return; }
      // A request that failed a schema is logged and counted like the thrown check it replaced, so the Logs view and
      // telemetry's error series read as before.
      console.debug(`${req.method} ${req.url} -> ${error.status}: ${error.message}`);
      send(res, error.status, { error: error.message, issues: error.issues }, "Error");
      return;
    }
    if (error instanceof IntegrationConflictError) {
      send(res, 409, { code: error.code, error: error.message, cardId: error.cardId, files: error.files, details: error.details }, errorType(error));
      return;
    }
    if (error instanceof CardChangedError) { send(res, 409, { code: "card_changed", error: error.message }, errorType(error)); return; }
    if (error instanceof PoisonedSessionError) { send(res, 409, { code: "session_rejected", error: error.message, cardId: error.cardId, runId: error.runId }, errorType(error)); return; }
    const message = error instanceof Error ? error.message : "Unknown error";
    const status = /not found/i.test(message) ? 404 : 400;
    console.debug(`${req.method} ${req.url} -> ${status}: ${message}`);
    send(res, status, { error: message }, errorType(error));
  }
});
server.on("error", (error) => { board.close(); closeSync(lock); unlinkSync(lockPath); console.error(error); process.exitCode = 1; });
server.listen(port, bindHost, () => { console.log(`Alice listening on http://${bindHost}:${port}`); process.send?.({ type: "listening" }); autoReview.start(); autoPickup.start(); telemetry.start(); push.start();
  autoPullRequest.start(); githubSync.start(); pullFeed.start();
  if (updates) {
    void updates.poll();
    // UI-only updates install on their own; ones that restart the server wait for the button.
    updateTimer = setInterval(() => void updates.poll(), 30_000);
  }
  // Starts queued while the previous server drained for a restart.
  for (const cardId of board.takeQueuedStarts()) {
    const card = board.getCard(cardId);
    if (!card || ["triage", "running", "done", "archived"].includes(card.status)) continue;
    try { worker.start(card, "manual", "from a start queued during the last restart", undefined, true); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      board.noteCard(cardId, `A start queued during the last restart could not run: ${message}`);
      console.error(`Queued start for card ${cardId} failed: ${message}`);
    }
  }
  // Boards whose GitHub main was never checked (added before this check existed, or gh was unavailable) are checked
  // once per start. This only records protection, which stops local Approve; it never changes a board's mode.
  for (const item of board.listBoards().filter(item => item.githubMainProtected === null && item.remoteUrl))
    void detectGithubIntegration(board, item.id, github, false).catch(error => console.error(`GitHub main check for ${item.repo}: ${error}`));
});
// Set once the dev supervisor asks for a drain. /api/status reports it so the UI can say a restart is coming.
const draining = { on: false };
let shuttingDown = false;
const shutdown = (signal: "SIGINT" | "SIGTERM" | "SIGBREAK" | "SIGHUP") => {
  // A second signal (systemctl restart after an update already began shutdown) must not close the database twice.
  if (shuttingDown) return;
  shuttingDown = true;
  // Open keep-alive and event-stream connections would keep the process alive, and their requests would hit a closed database.
  server.close(); server.closeAllConnections(); clearInterval(updateTimer); push.stop(); autoPickup.shutdown(); githubSync.shutdown(); pullFeed.shutdown(); chats.shutdown();
  // No new runs from here on: a push refused by a hook would otherwise start a fix run after the workers were stopped. The refusal stays recorded for the next start.
  worker.stopStarts(); void Promise.all([autoReview.shutdown(), autoPullRequest.drain()]).then(() => worker.shutdown(`server received ${signal}`)).then(() => telemetry.shutdown()).then(() => { board.close(); closeSync(lock); unlinkSync(lockPath); if (process.connected) process.disconnect(); process.exit(); }); };
// The dev supervisor (scripts/dev-server.mjs) asks for a drain before reloading code, so
// integrating one card into this checkout does not kill other cards' Pi runs.
const startDrain = (onDrained: () => void) => {
  if (draining.on) return;
  draining.on = true;
  autoPickup.shutdown();
  // Agent reviews count too: a restart would kill the reviewer mid-review.
  process.send?.({ type: "draining", activeRuns: worker.activeCount + autoReview.activeCount + autoPullRequest.activeCount });
  void Promise.all([worker.drain(), autoReview.drain(), autoPullRequest.drain()]).then(onDrained);
};
process.on("message", (message: unknown) => {
  const type = (message as { type?: unknown } | null)?.type;
  // Windows has no SIGTERM to send: killing a process there is abrupt, so the parent asks over IPC instead.
  if (type === "shutdown") shutdown("SIGTERM");
  if (type === "drain") startDrain(() => process.send?.({ type: "drained" }));
});
// Without the supervisor (npm start under systemd), SIGUSR2 drains and then exits so the service manager restarts
// the server with whatever is on disk. scripts/update.sh sends it after pulling.
process.on("SIGUSR2", () => { console.log("Update requested: draining active runs, then exiting."); startDrain(() => shutdown("SIGTERM")); });
process.once("SIGINT", () => shutdown("SIGINT")); process.once("SIGTERM", () => shutdown("SIGTERM"));
// Windows never delivers SIGTERM. Ctrl+Break arrives as SIGBREAK and closing the console window as SIGHUP, so those
// run the same graceful shutdown; a service wrapper can also send the "shutdown" IPC message above.
if (process.platform === "win32") for (const signal of ["SIGBREAK", "SIGHUP"] as const) process.once(signal, () => shutdown(signal));
