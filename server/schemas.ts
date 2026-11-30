// Request schemas for the API routes in server/index.ts. They describe the wire: field types, enums, patterns, ranges and
// structure, each with the message the hand-written check before it gave. Rules that read the board (a GitHub remote
// for pull-request mode, say) stay in Board, which also repeats the static checks for its other callers.
// Zod stays on the server: shared/ and src/ are bundled for the browser, so these live here, not beside the
// validators in shared/agent-models.ts and shared/shared-caches.ts.
import { z } from "zod";
import { agentPhases, modelPattern, thinkingLevels } from "../shared/agent-models.js";
import { sharedCaches } from "../shared/shared-caches.js";
import { repoColors, repoIcons } from "../src/repo-appearance.js";
import { maxStaleReviewDays } from "../src/stale-review.js";
import { themeNames } from "../src/themes.js";
import { cardPriority, cardSource, closeReasons } from "./board.js";
import { isDiscordWebhookUrl } from "./discord.js";
import { maxMachineAgents } from "./repo-limits.js";

export const rule = (error: string) => ({ error });
export const fingerprint = (message: string) => z.string(rule(message)).regex(/^[a-f0-9]{64}$/, rule(message));
export const cardIds = (message: string) => z.array(z.string(rule(message)), rule(message));
/** The cards a bulk action (archive, unarchive, purge attachments) applies to. */
export const cardSelection = z.object({ cardIds: cardIds("cardIds must be an array of card IDs") });
export const pullNumber = z.string().regex(/^\d{1,9}$/).transform(Number);
export const repoPath = z.object({ repo: z.string(rule("Repository path is required")).refine(value => value.trim() !== "", rule("Repository path is required")) });
/**
 * A body read by destructuring the fields it names, as these routes always did: any JSON value but null reads as
 * having none of them, so an array or a number is accepted as no options. Other keys pass through unchecked.
 */
export const destructured = <S extends z.core.$ZodLooseShape>(shape: S) =>
  z.preprocess(value => value !== null && (typeof value !== "object" || Array.isArray(value)) ? {} : value, z.looseObject(shape));

// One model choice: chats, and each phase of the global and board settings.
const modelName = (label: string) => {
  const message = rule(`${label}.model must be a Pi model pattern such as anthropic/claude-sonnet-4-5 (maximum 200 characters, no spaces)`);
  return z.string(message).trim().max(200, message).refine(value => !value || modelPattern.test(value), message);
};
const thinkingLevel = (label: string) => z.enum(["", ...thinkingLevels], rule(`${label}.thinking must be empty or one of ${thinkingLevels.join(", ")}`));
const agentModel = (label: string) => z.strictObject({ model: modelName(label).optional(), thinking: thinkingLevel(label).optional() }, rule(`${label} must be an object with model and thinking`));
const phaseModels = Object.fromEntries(agentPhases.map(phase => [phase, agentModel(`agentModels.${phase}`).optional()])) as Record<(typeof agentPhases)[number], z.ZodOptional<ReturnType<typeof agentModel>>>;
const agentModelsRule = { error: (issue: z.core.$ZodRawIssue) => issue.code === "unrecognized_keys" ? `Unknown agent phase: ${issue.keys[0]}` : "agentModels must be an object" };
/** Global settings: a model choice per phase; a missing phase or field inherits. */
export const agentModels = z.strictObject(phaseModels, agentModelsRule);
/** A board's choices, plus the optional retry rung of its model ladder. */
export const boardAgentModels = z.strictObject({ ...phaseModels, retry: agentModel("agentModels.retry").optional() }, agentModelsRule);
export const chatModel = destructured({ model: modelName("chat").optional(), thinking: thinkingLevel("chat").optional() });

const cardText = rule("Title and description are required");
export const cardFields = z.object({ title: z.string(cardText).max(200, cardText).trim().min(1, cardText), body: z.string(cardText).max(16000, cardText), priority: cardPriority.optional() });
/** A change sent with `from: "triage"` applies only while the card is still in Triage (a follow-up decided in review). */
export const fromTriage = z.literal("triage", rule("from must be triage")).optional();
const checkedRule = rule("checked must hold the title and body you checked");
/** An edit to a card. `checked` is the title and body the edit was based on; see Board.updateCard. */
export const cardEdit = cardFields.extend({ from: fromTriage, checked: z.object({ title: z.string(checkedRule), body: z.string(checkedRule) }, checkedRule).optional() });
const keyRule = rule("Idempotency key must be 1 to 200 characters"), dependsOnRule = rule("dependsOn must be an array of card IDs");
const uploadsRule = rule("uploads must be an array of upload IDs");
/** A new card. Its dependencies, Triage choice and uploads are checked only once the idempotency key is known to be new, so a replay still returns the card. */
export const newCard = cardFields.extend({
  idempotencyKey: z.string(keyRule).max(200, keyRule).refine(value => value.trim() !== "", keyRule).nullish(),
  dependsOn: z.unknown().optional(),
  triage: z.unknown().optional(),
  uploads: z.unknown().optional(),
  source: cardSource,
  origin: z.unknown().optional(),
});
export const newCardOnly = z.object({
  triage: z.boolean(rule("triage must be true or false")).optional(),
  uploads: z.array(z.string(uploadsRule), uploadsRule).max(50, uploadsRule).nullish(),
  dependsOn: z.array(z.string(dependsOnRule).regex(/^[\w-]+$/, dependsOnRule), dependsOnRule).max(50, dependsOnRule).nullish(),
});

const agentsRule = rule(`Agents at once must be 0 (automatic) or from 1 to ${maxMachineAgents}`);
const webhookRule = rule("discordWebhookUrl must be empty or a https://discord.com/api/webhooks/ URL");
export const settingsPatch = z.object({
  confirmRunStart: z.boolean(rule("confirmRunStart must be a boolean")).optional(),
  notifyOnReview: z.boolean(rule("notifyOnReview must be a boolean")).optional(),
  cardDetailsLayout: z.enum(["dialog", "side"], rule("cardDetailsLayout must be dialog or side")).optional(),
  theme: z.enum(themeNames, rule(`theme must be one of: ${themeNames.join(", ")}`)).optional(),
  density: z.enum(["compact", "default", "cozy"], rule("density must be compact, default, or cozy")).optional(),
  discordWebhookUrl: z.string(webhookRule).refine(value => value === "" || isDiscordWebhookUrl(value), webhookRule).optional(),
  showCardModels: z.boolean(rule("showCardModels must be a boolean")).optional(),
  telemetryEnabled: z.boolean(rule("telemetryEnabled must be a boolean")).optional(),
  maxActiveAgents: z.int(rule("maxActiveAgents must be an integer, 0 for automatic")).min(0, agentsRule).max(maxMachineAgents, agentsRule).optional(),
  agentModels: agentModels.optional(),
}).refine(input => Object.keys(input).length > 0, rule("Specify a setting to update"));

const pickupRule = rule("Specify autoPickupEnabled and pickupConcurrency together, with an optional integer pickupDailyLimit and an optional pickupCostBudget (USD or null for off)");
const diffLimitRule = rule("Update autoReviewMaxFiles and autoReviewMaxPatchChars as integers (0 for no limit), separately from other board settings");
const alone = (setting: string, type: string) => rule(`Update ${setting} as ${type}, separately from other board settings`);
const appearanceRule = { error: (issue: z.core.$ZodRawIssue) => typeof issue.input === "string" ? "Invalid repository icon or color" : "Specify icon and color together" };
const cacheNames = Object.keys(sharedCaches) as [keyof typeof sharedCaches, ...(keyof typeof sharedCaches)[]];
const staleRule = rule(`Stale review days must be a whole number from 0 (off) to ${maxStaleReviewDays}`);
const concurrencyRule = rule("Auto-pickup concurrency must be between 1 and 4"), dailyLimitRule = rule("Auto-pickup daily start limit must be 0 (no limit) or between 1 and 99");
const budgetRule = rule("Auto-pickup daily cost budget must be off or between $0.01 and $10,000"), reviewConcurrencyRule = rule("Agent review concurrency must be between 1 and 4");
const diffLimit = (name: string, max: number) => z.int(diffLimitRule).min(0, rule(`${name} must be 0 (no limit) or at most ${max}`)).max(max, rule(`${name} must be 0 (no limit) or at most ${max}`));
/**
 * Board settings arrive one group per request. The first group the request names, in this order, decides: its keys
 * may not be mixed with others, except where older clients send extras (pickup ignores them, and the removed
 * verificationCommand rides along with autoReviewEnabled), and its required keys must all be present.
 */
const settingGroups = [
  { name: "appearance", keys: ["icon", "color"], required: ["icon", "color"], mixed: "Update appearance separately from other board settings", missing: "Specify icon and color together" },
  { name: "agentModels", keys: ["agentModels"], mixed: "Update agentModels separately from other board settings" },
  { name: "integration", keys: ["integration"], mixed: "Update integration separately from other board settings" },
  { name: "remoteUrl", keys: ["remoteUrl"], mixed: alone("remoteUrl", "a string").error },
  { name: "pickup", keys: ["autoPickupEnabled", "pickupConcurrency", "pickupDailyLimit", "pickupCostBudget"], required: ["autoPickupEnabled", "pickupConcurrency"], missing: pickupRule.error },
  { name: "sharedCaches", keys: ["sharedCaches"], mixed: "Update sharedCaches separately from other board settings" },
  { name: "pushMainAfterMerge", keys: ["pushMainAfterMerge"], mixed: alone("pushMainAfterMerge", "a boolean").error },
  { name: "autoPullRequest", keys: ["autoPullRequestEnabled"], mixed: alone("autoPullRequestEnabled", "a boolean").error },
  { name: "diffLimits", keys: ["autoReviewMaxFiles", "autoReviewMaxPatchChars"], mixed: diffLimitRule.error },
  { name: "staleReviewDays", keys: ["staleReviewDays"], mixed: "Update staleReviewDays separately from other board settings" },
  { name: "limits", keys: ["limitsEnabled"], mixed: alone("limitsEnabled", "a boolean").error },
  { name: "autoReviewConcurrency", keys: ["autoReviewConcurrency"], mixed: alone("autoReviewConcurrency", "an integer from 1 to 4").error },
  { name: "autoReview", keys: ["autoReviewEnabled", "verificationCommand"], mixed: alone("autoReviewEnabled", "a boolean").error },
] as const satisfies SettingRule[];
interface SettingRule { name: string; keys: readonly string[]; required?: readonly string[]; mixed?: string; missing?: string }
type SettingGroup = (typeof settingGroups)[number];
const groupOf = (input: object): SettingGroup | undefined =>
  // verificationCommand alone names no group: it only rides along with autoReviewEnabled.
  settingGroups.find(group => group.keys.some(key => key in input && key !== "verificationCommand"));
/** Which group of board settings a checked request updates. */
export const boardSettingGroup = (input: object): SettingGroup["name"] => groupOf(input)!.name;

/** A pickup request drops whatever else it carries before any field is checked, as older clients relied on. */
const pickupKeysOnly = (input: unknown) => {
  if (!input || typeof input !== "object" || Array.isArray(input) || groupOf(input)?.name !== "pickup") return input;
  const keys: readonly string[] = settingGroups.find(group => group.name === "pickup")!.keys;
  return Object.fromEntries(Object.entries(input).filter(([key]) => keys.includes(key)));
};
/**
 * The group check reads the request's own keys before any field is parsed, so a mix is refused even when a value in
 * the other group is also invalid, and a key Zod would drop (an own `__proto__`) still counts.
 */
const oneSettingGroup = (input: unknown, ctx: z.RefinementCtx) => {
  // A value that is not an object fails the object schema below.
  if (input === null || typeof input !== "object") return;
  const keys = Object.keys(input), group: SettingRule | undefined = groupOf(input);
  if (!group) { ctx.addIssue({ code: "custom", message: `Unknown board setting: ${keys.join(", ") || "none given"}`, path: keys.slice(0, 1) }); return; }
  const stray = group.mixed === undefined ? undefined : keys.find(key => !group.keys.includes(key));
  if (stray !== undefined) { ctx.addIssue({ code: "custom", message: group.mixed, path: [stray] }); return; }
  const missing = group.required?.find(key => !(key in input));
  if (missing !== undefined) ctx.addIssue({ code: "custom", message: group.missing, path: [missing] });
};
// Unknown keys stay, so verificationCommand reaches the handler untouched.
export const boardSettings = z.unknown().superRefine(oneSettingGroup).pipe(z.preprocess(pickupKeysOnly, z.looseObject({
  icon: z.enum(repoIcons, appearanceRule).optional(),
  color: z.enum(Object.keys(repoColors) as [keyof typeof repoColors, ...(keyof typeof repoColors)[]], appearanceRule).optional(),
  agentModels: boardAgentModels.optional(),
  integration: z.enum(["local", "github-pr"], rule("Integration must be local or github-pr")).optional(),
  remoteUrl: z.string(alone("remoteUrl", "a string")).optional(),
  autoPickupEnabled: z.boolean(pickupRule).optional(),
  pickupConcurrency: z.int(pickupRule).min(1, concurrencyRule).max(4, concurrencyRule).optional(),
  pickupDailyLimit: z.int(pickupRule).min(0, dailyLimitRule).max(99, dailyLimitRule).optional(),
  pickupCostBudget: z.number(pickupRule).min(0.01, budgetRule).max(10_000, budgetRule).nullable().optional(),
  sharedCaches: z.array(z.enum(cacheNames, { error: issue => `Unknown shared cache ${JSON.stringify(issue.input)}; known caches are ${cacheNames.join(", ")}` }), rule("sharedCaches must be an array of cache names")).optional(),
  pushMainAfterMerge: z.boolean(alone("pushMainAfterMerge", "a boolean")).optional(),
  autoPullRequestEnabled: z.boolean(alone("autoPullRequestEnabled", "a boolean")).optional(),
  autoReviewMaxFiles: diffLimit("Auto-review file limit", 100_000).optional(),
  autoReviewMaxPatchChars: diffLimit("Auto-review patch size limit", 1_000_000_000).optional(),
  staleReviewDays: z.int(staleRule).min(0, staleRule).max(maxStaleReviewDays, staleRule).optional(),
  limitsEnabled: z.boolean(alone("limitsEnabled", "a boolean")).optional(),
  autoReviewConcurrency: z.int(alone("autoReviewConcurrency", "an integer from 1 to 4")).min(1, reviewConcurrencyRule).max(4, reviewConcurrencyRule).optional(),
  autoReviewEnabled: z.boolean(alone("autoReviewEnabled", "a boolean")).optional(),
})));

const viewRule = rule("Send a viewer id, whether it is looking, and the update's revision");
export const chatView = z.object({ viewer: z.string(viewRule).regex(/^[\w-]{1,64}$/, viewRule), looking: z.boolean(viewRule), revision: z.int(viewRule).min(1, viewRule) });
export const chatMessageRule = rule("Write a message of up to 16000 characters");
const discussionRule = rule("Write a message of up to 4000 characters, or attach a file"), attachmentIdsRule = rule("attachmentIds must be an array of attachment IDs");
export const discussionMessage = z.object({
  attachmentIds: z.array(z.string(attachmentIdsRule).regex(/^[\w-]+$/, attachmentIdsRule), attachmentIdsRule).max(50, attachmentIdsRule).default([]),
  message: z.string(discussionRule).max(4000, discussionRule),
}).refine(input => input.message.trim() !== "" || input.attachmentIds.length > 0, discussionRule);
const commentRule = rule("Invalid review comment");
export const reviewComment = z.object({ fingerprint: fingerprint("Invalid review comment"), path: z.string(commentRule), line: z.int(commentRule), body: z.string(commentRule).max(1000, commentRule).refine(value => value.trim() !== "", commentRule) });
const prRule = rule("Pull request title (up to 250 characters) and body (up to 20,000) are required");
/** A pull request's title and body, checked on GitHub boards only; a local board's Approve ignores them. */
export const pullRequestDraft = z.object({ title: z.string(prRule).max(250, prRule).refine(value => value.trim() !== "", prRule), body: z.string(prRule).max(20_000, prRule) });
const closeRule = rule("note must be text of at most 500 characters");
export const closeReview = z.object({ reason: z.enum(closeReasons, rule(`reason must be one of ${closeReasons.join(", ")}`)).nullish(), note: z.string(closeRule).max(500, closeRule).nullish(), from: fromTriage }, rule("Expected a JSON object"))
  .refine(input => !(input.note?.trim() && input.reason == null), rule("A note needs a reason; use reason other for free text"));
