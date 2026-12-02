// The API contract: every route's path parameters, request body and responses, keyed by method and path. The route
// table in server/index.ts gives each entry its handler (server/router.ts refuses a route missing from either side),
// server/openapi.ts turns this into docs/openapi.json, and tests/contract.test.ts calls every route and checks each
// answer against it. Every route can also answer an error status with `apiError`.
import { z } from "zod";
import type { BodyWhen } from "./router.js";
import {
  boardSettings,
  boardSettingsRequest,
  cardEdit,
  cardIds,
  cardSelection,
  chatMessageRule,
  chatModel,
  chatView,
  closeReview,
  destructured,
  discussionMessage as discussionInput,
  fingerprint,
  humanCheck,
  newCard,
  newCardOnly,
  pullNumber,
  pullRequestDraft as pullRequestFields,
  repoPath,
  resolveCreate,
  reviewComment as reviewCommentInput,
  rule,
  settingsPatch,
  statusMove,
} from "./schemas.js";
import { pushSubscription } from "./push.js";
import { card, doctorCheck, logEntry, run, stats } from "../shared/wire.js";
import {
  attachment,
  autoReviewEntry,
  autoReviewJob,
  cardHistoryEntry,
  chat,
  chatEvent,
  chatLive,
  chatMessage,
  dependencies,
  discussionMessage,
  draftProgress,
  draftWithHooks,
  listedBoard,
  listedPullRequest,
  localMerges,
  mainRecovery,
  mergeFailure,
  ok,
  pushProgress,
  readyCheck,
  repoBoard,
  reviewComment,
  reviewDiff,
  runningItem,
  serverStatus,
  settings,
  stagedUpload,
  updateState,
} from "../shared/api.js";

/** A path segment named by `:name` is an ID unless the route's params schema says otherwise. */
export const pathId = z.string().regex(/^[\w-]+$/);
/** A response that is not JSON: its media type and, for a stream of server-sent events, the schema of each event's JSON data. */
export type Media = { media: string; events?: z.ZodType };
export interface Endpoint {
  /** Path parameters that are not IDs; any other `:name` must match `[\w-]+`. */
  params?: Record<string, z.ZodType<unknown, string>>;
  /** The JSON request body, and when the route reads it (see BodyWhen; `always` unless set). */
  body?: z.ZodType;
  bodyWhen?: BodyWhen;
  /** Schemas the handler applies after its lookups: a GitHub board's pull request fields, say, or a new card's dependencies. */
  checks?: Record<string, z.ZodType>;
  /**
   * What a client must send for the call to succeed, when `body` checks less up front because the rest waits for a
   * lookup (`checks`, or a rule in the handler). docs/openapi.json documents this instead of `body`; the router still
   * checks `body` first and the handler the rest, so a missing board answers 404 before a bad field.
   */
  request?: z.ZodType;
  /** The query parameters the handler reads; an optional schema marks an optional parameter. Documentation only: handlers parse them. */
  query?: Record<string, z.ZodType>;
  /** The request body is a raw file: its name in `?name=`, its media type in Content-Type. */
  upload?: true;
  /** What each success status answers. */
  responses: Record<number, z.ZodType | Media>;
}

const raw = (media: string): Media => ({ media });
const fingerprintOnly = (message: string) =>
  z.object({ fingerprint: fingerprint(message) });
const reviewed = fingerprintOnly("Open the review diff before approving");
const prDraftReviewed = fingerprintOnly(
  "Work changed since review; refresh the diff before approving",
);
const fileName = z.string().min(1).max(255).describe("The file's name.");

export const api = {
  // Prometheus metrics for the operator's own monitoring; off (404) unless TOPIARY_METRICS=1. See docs/metrics.md.
  "GET /metrics": { responses: { 200: raw("text/plain") } },
  "GET /api/status": { responses: { 200: serverStatus } },
  "GET /api/push/key": {
    responses: { 200: z.strictObject({ publicKey: z.string() }) },
  },
  "POST /api/push/subscriptions": {
    body: pushSubscription,
    responses: { 201: ok },
  },
  "DELETE /api/push/subscriptions": {
    body: z.object({ endpoint: z.string(rule("endpoint is required")) }),
    responses: { 200: ok },
  },
  "POST /api/update": { responses: { 202: updateState } },
  "GET /api/logs": {
    query: {
      after: z
        .string()
        .regex(/^\d+$/)
        .optional()
        .describe("Only entries after this sequence number."),
    },
    responses: {
      200: z.strictObject({
        startedAt: z.string(),
        entries: z.array(logEntry),
      }),
    },
  },
  "GET /api/settings": { responses: { 200: settings } },
  "PATCH /api/settings": { body: settingsPatch, responses: { 200: settings } },
  "POST /api/telemetry/doctor": {
    body: destructured({ checks: z.unknown().optional() }),
    request: z.object({
      checks: z
        .array(z.string())
        .max(50)
        .optional()
        .describe(
          "The names of the doctor checks that failed; unknown names are ignored.",
        ),
    }),
    responses: { 202: ok },
  },
  "GET /api/doctor": { responses: { 200: z.array(doctorCheck) } },
  "GET /api/models": {
    responses: {
      200: z.strictObject({
        models: z.array(z.string()),
        error: z.string().optional(),
      }),
    },
  },
  "GET /api/path-suggestions": {
    query: {
      path: z
        .string()
        .max(1024)
        .optional()
        .describe(
          "An absolute path or one starting with ~/; empty or relative suggests nothing.",
        ),
    },
    responses: { 200: z.array(z.string()) },
  },
  "GET /api/repository-root": {
    query: {
      path: z
        .string()
        .min(1)
        .describe("An absolute path or one starting with ~/."),
    },
    responses: {
      200: z.strictObject({ root: z.string(), hasCommit: z.boolean() }),
    },
  },
  "GET /api/boards": { responses: { 200: z.array(listedBoard) } },
  "POST /api/boards": { body: repoPath, responses: { 201: repoBoard } },
  "GET /api/cards": { responses: { 200: z.array(card) } },
  "GET /api/running": { responses: { 200: z.array(runningItem) } },
  "GET /api/stats": {
    query: {
      days: z
        .string()
        .regex(/^(all|\d{1,4})$/)
        .optional()
        .describe("Whole days from 1 to 3650, or all; 30 when absent."),
      repo: z
        .string()
        .optional()
        .describe("One board's repository; every visible board when absent."),
    },
    responses: { 200: stats },
  },
  "PATCH /api/boards/:board": { body: repoPath, responses: { 200: repoBoard } },
  "DELETE /api/boards/:board": { responses: { 200: ok } },
  "POST /api/boards/:board/pull-requests/:number/merge": {
    params: { number: pullNumber },
    responses: { 200: ok },
  },
  "GET /api/boards/:board/pull-requests": {
    responses: { 200: z.array(listedPullRequest) },
  },
  "POST /api/boards/:board/auto-pickup/reset-limit": {
    responses: { 200: repoBoard },
  },
  "POST /api/boards/:board/sync": { responses: { 200: repoBoard } },
  "PATCH /api/boards/:board/settings": {
    body: boardSettings,
    request: boardSettingsRequest,
    responses: { 200: repoBoard },
  },
  "GET /api/boards/:board/local-merges": { responses: { 200: localMerges } },
  "POST /api/boards/:board/main/reset": {
    body: z.object({
      tip: z
        .string(rule("Confirm the local main commit to reset (tip)"))
        .regex(
          /^[a-f0-9]{40,64}$/,
          rule("Confirm the local main commit to reset (tip)"),
        ),
    }),
    responses: { 200: z.strictObject({ main: mainRecovery.nullable() }) },
  },
  "POST /api/boards/:board/cards-seen": {
    body: z.object({
      cardIds: cardIds("cardIds must list the loaded card ids").max(
        5000,
        rule("cardIds must list the loaded card ids"),
      ),
    }),
    responses: { 200: z.strictObject({ cardIds: z.array(z.string()) }) },
  },
  "GET /api/boards/:board/conflicts": {
    responses: { 200: z.array(mergeFailure) },
  },
  "POST /api/boards/:board/conflict-hotspots/dismiss": {
    body: z.object({
      file: z
        .string(rule("file must name the conflicting file"))
        .min(1, rule("file must name the conflicting file"))
        .max(4096, rule("file must name the conflicting file")),
    }),
    responses: { 200: ok },
  },
  "POST /api/boards/:board/resolve-create": {
    body: resolveCreate,
    request: z.object({ idempotencyKey: z.string().min(1).max(200) }),
    responses: { 200: z.strictObject({ card: card.nullable() }) },
  },
  "POST /api/boards/:board/uploads": {
    upload: true,
    query: { name: fileName },
    responses: { 201: stagedUpload },
  },
  "GET /api/boards/:board/cards/:card/attachments": {
    responses: { 200: z.array(attachment) },
  },
  "POST /api/boards/:board/cards/:card/attachments": {
    upload: true,
    query: {
      name: fileName,
      run: z
        .string()
        .optional()
        .describe("The run whose agent saved the file (topiary attach)."),
    },
    responses: { 201: attachment },
  },
  // Raster images render inline with their own type; any other file downloads as application/octet-stream.
  "GET /api/boards/:board/cards/:card/attachments/:attachment": {
    responses: { 200: raw("*/*") },
  },
  "DELETE /api/boards/:board/cards/:card/attachments/:attachment": {
    responses: { 200: ok },
  },
  "DELETE /api/boards/:board/cards/:card/comments/:comment": {
    responses: { 200: ok },
  },
  "DELETE /api/boards/:board/cards/:card/dependencies/:dependency": {
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/archive": {
    body: cardSelection,
    responses: { 200: z.array(card) },
  },
  "POST /api/boards/:board/cards/unarchive": {
    body: cardSelection,
    responses: { 200: z.array(card) },
  },
  "POST /api/boards/:board/cards/purge-attachments": {
    body: cardSelection,
    responses: {
      200: z.array(
        z.strictObject({
          cardId: z.string(),
          files: z.number(),
          bytes: z.number(),
        }),
      ),
    },
  },
  "GET /api/boards/:board/chats/:chat/images/:hash": {
    params: { hash: z.string().regex(/^[a-f0-9]{64}$/) },
    responses: { 200: raw("image/*") },
  },
  "GET /api/boards/:board/chats": {
    responses: { 200: z.array(chat.extend({ pending: z.boolean() })) },
  },
  "POST /api/boards/:board/chats": {
    body: chatModel,
    responses: { 201: chat },
  },
  "GET /api/boards/:board/chats/:chat": {
    responses: {
      200: z.strictObject({
        chat,
        messages: z.array(chatMessage),
        live: chatLive,
      }),
    },
  },
  "DELETE /api/boards/:board/chats/:chat": { responses: { 200: ok } },
  "PATCH /api/boards/:board/chats/:chat": {
    body: chatModel,
    responses: { 200: chat },
  },
  "POST /api/boards/:board/chats/:chat/messages": {
    body: z.object({
      message: z
        .string(chatMessageRule)
        .max(16000, chatMessageRule)
        .refine((value) => value.trim() !== "", chatMessageRule),
    }),
    responses: { 202: chatMessage },
  },
  "POST /api/boards/:board/chats/:chat/discard": {
    responses: { 200: z.strictObject({ discarded: z.boolean() }) },
  },
  "POST /api/boards/:board/chats/:chat/stop": { responses: { 200: ok } },
  "POST /api/boards/:board/chats/:chat/view": {
    body: chatView,
    responses: {
      200: z.strictObject({ ok: z.literal(true), known: z.boolean() }),
    },
  },
  "GET /api/boards/:board/chats/:chat/events": {
    query: {
      viewer: z
        .string()
        .regex(/^[\w-]{1,64}$/)
        .optional()
        .describe("This stream's view id, for read tracking."),
      looking: z
        .literal("1")
        .optional()
        .describe("1 when the operator is looking at the chat."),
    },
    responses: { 200: { media: "text/event-stream", events: chatEvent } },
  },
  "GET /api/boards/:board/cards": { responses: { 200: z.array(card) } },
  // 200 when the idempotency key already made a card on this board, which comes back unchanged.
  "POST /api/boards/:board/cards": {
    body: newCard,
    checks: { created: newCardOnly },
    request: newCard.extend({
      ...newCardOnly.shape,
      origin: z.enum(["ui", "api"]).optional(),
    }),
    responses: { 200: card, 201: card },
  },
  "PATCH /api/boards/:board/cards/:card": {
    body: cardEdit,
    responses: { 200: card },
  },
  "GET /api/boards/:board/cards/:card/follow-ups": {
    query: { runId: z.array(z.string().min(1)).min(1).describe("One of the card's runs. Repeat it to list the follow-ups of several runs, as a reviewer suggestion carried over from an earlier attempt keeps that attempt's key.") },
    responses: { 200: z.array(card) },
  },
  "GET /api/boards/:board/cards/:card/runs": {
    responses: { 200: z.array(run) },
  },
  "GET /api/boards/:board/cards/:card/auto-review": {
    responses: { 200: z.array(autoReviewEntry) },
  },
  // Review again: queues another agent review of a run whose review stopped without a verdict.
  "POST /api/boards/:board/cards/:card/review-again": {
    responses: { 202: card },
  },
  "POST /api/boards/:board/cards/:card/human-checks": {
    body: humanCheck,
    responses: { 200: autoReviewJob },
  },
  "GET /api/boards/:board/cards/:card/history": {
    responses: { 200: z.array(cardHistoryEntry) },
  },
  "GET /api/boards/:board/cards/:card/push-progress": {
    responses: { 200: pushProgress.nullable() },
  },
  "GET /api/boards/:board/cards/:card/approval": {
    responses: { 200: z.strictObject({ pending: z.boolean() }) },
  },
  // With ?fingerprint, only the fingerprint.
  "GET /api/boards/:board/cards/:card/review": {
    query: {
      fingerprint: z
        .string()
        .optional()
        .describe("Present (any value) to get only the fingerprint."),
    },
    responses: {
      200: z.union([reviewDiff, z.strictObject({ fingerprint: z.string() })]),
    },
  },
  "GET /api/boards/:board/cards/:card/ready-check": {
    responses: { 200: readyCheck },
  },
  "GET /api/boards/:board/cards/:card/dependencies": {
    responses: { 200: dependencies },
  },
  "POST /api/boards/:board/cards/:card/dependencies": {
    body: z.object({
      dependsOn: z
        .string(rule("dependsOn must be a card ID"))
        .regex(/^[\w-]+$/, rule("dependsOn must be a card ID")),
    }),
    responses: { 200: card },
  },
  "GET /api/boards/:board/cards/:card/discussion": {
    responses: {
      200: z.strictObject({
        messages: z.array(discussionMessage),
        pending: z.boolean(),
      }),
    },
  },
  "POST /api/boards/:board/cards/:card/discussion": {
    body: discussionInput,
    responses: { 202: discussionMessage },
  },
  "GET /api/boards/:board/cards/:card/comments": {
    responses: { 200: z.array(reviewComment) },
  },
  "POST /api/boards/:board/cards/:card/comments": {
    body: reviewCommentInput,
    responses: { 201: reviewComment },
  },
  "POST /api/boards/:board/cards/:card/request-changes": {
    body: fingerprintOnly("Open the review diff before requesting changes"),
    responses: { 200: z.array(reviewComment) },
  },
  "DELETE /api/boards/:board/cards/:card/conflict": { responses: { 200: ok } },
  // The new run, or `queued` during a restart drain.
  "POST /api/boards/:board/cards/:card/start": {
    responses: {
      202: z.union([
        run,
        z.strictObject({ queued: z.literal(true), cardId: z.string() }),
      ]),
    },
  },
  "DELETE /api/boards/:board/cards/:card/start": {
    responses: { 200: z.strictObject({ cancelled: z.boolean() }) },
  },
  "GET /api/boards/:board/cards/:card/pr-draft": {
    responses: { 200: draftProgress },
  },
  "POST /api/boards/:board/cards/:card/pr-draft": {
    body: destructured({}),
    checks: { github: prDraftReviewed },
    request: prDraftReviewed,
    responses: { 200: draftWithHooks },
  },
  "POST /api/boards/:board/cards/:card/approve": {
    body: z.object({
      fingerprint: z.unknown().optional(),
      title: z.unknown().optional(),
      body: z.unknown().optional(),
      agentApproved: z.unknown().optional(),
    }),
    checks: { pullRequest: pullRequestFields, review: reviewed },
    request: z.union([
      z.strictObject({ agentApproved: z.literal(true) }).meta({
        title: "agent-approved",
        description:
          "Local boards only: approves the work the agent reviewer approved, without a diff the person opened.",
      }),
      z.strictObject(reviewed.shape).meta({
        title: "reviewed diff",
        description:
          "Either board: approves the diff the person opened, named by its fingerprint. On a GitHub board the pull request uses the draft Topiary prepared.",
      }),
      z.strictObject({ ...reviewed.shape, ...pullRequestFields.shape }).meta({
        title: "reviewed diff with pull request text",
        description:
          "GitHub boards only: the pull request's own title and body, sent together.",
      }),
    ]),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/create-plan": {
    responses: { 201: card },
  },
  "POST /api/boards/:board/cards/:card/accept-findings": {
    body: fingerprintOnly("Open the review before accepting findings"),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/publish": {
    responses: { 200: z.strictObject({ card, main: mainRecovery.nullable() }) },
  },
  "PUT /api/boards/:board/cards/:card/pull-request": {
    body: z.object({
      url: z.string(
        rule(
          "url must be a pull request link, or empty to use the topiary/<card> branch",
        ),
      ),
    }),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/withdraw": { responses: { 200: card } },
  "POST /api/boards/:board/cards/:card/resolve": {
    body: z.object({
      acknowledged: z.literal(
        true,
        rule("Confirm that you inspected the interrupted worktree"),
      ),
    }),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/close": {
    body: closeReview,
    bodyWhen: "ifPresent",
    responses: { 200: card },
  },
  // With `withDependencies` (to Ready), every card that moved, this one first.
  "POST /api/boards/:board/cards/:card/status": {
    body: statusMove,
    request: statusMove.extend({ withDependencies: z.boolean().optional() }),
    responses: { 200: z.union([card, z.array(card)]) },
  },
  "POST /api/boards/:board/cards/:card/stop": { responses: { 202: ok } },
} satisfies Record<string, Endpoint>;
