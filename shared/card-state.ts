// Where a card stands, as the UI and the CLI (scripts/cli-*.mjs) both show it. The CLI loads this file through Node's
// type stripping, so import only types here: a value import would need a ".ts" specifier Node can resolve.
import type { Card, CardStatus, ReviewAction, ReviewWait } from "./wire.js";

/**
 * Whether Approve merges a board's cards into local main: not on a pull-request board, and not where GitHub's main
 * only accepts pull requests unless someone chose Local merge. Approve all and its lane button follow it too.
 */
export const mergesLocally = (board: {
  integration?: string;
  githubMainProtected?: boolean | null;
  integrationChosen?: boolean;
}): boolean =>
  board.integration !== "github-pr" &&
  !(board.githubMainProtected && !board.integrationChosen);

type CardRef = { id: string; title: string };
/** What Approve all did: the cards it merged, the card it stopped at and why, and the cards it did not merge. */
export type ApproveAllResult = {
  merged: CardRef[];
  stopped: (CardRef & { reason: string }) | null;
  notMerged: CardRef[];
};

/** Approve all's order: oldest first, as the Today page lists them. */
export const approveAllOrder = <T extends CardRef & { updatedAt: string }>(
  cards: T[],
): T[] =>
  [...cards].sort(
    (a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id),
  );

/**
 * Approve all, for the web app and `topiary approve-approved`: approves `cards` oldest first with the single-card Approve
 * (`approve`), one at a time, and stops at the first that fails. It keeps no state of its own, so every card it got to is
 * a normal approval, and if it dies part-way the rest simply wait in Review.
 */
export async function approveInOrder<T extends CardRef & { updatedAt: string }>(
  cards: T[],
  approve: (card: T) => Promise<unknown>,
): Promise<ApproveAllResult> {
  const ordered = approveAllOrder(cards),
    ref = (card: T): CardRef => ({ id: card.id, title: card.title });
  const merged: CardRef[] = [];
  for (const [index, card] of ordered.entries()) {
    try {
      await approve(card);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        merged,
        stopped: { ...ref(card), reason },
        notMerged: ordered.slice(index).map(ref),
      };
    }
    merged.push(ref(card));
  }
  return { merged, stopped: null, notMerged: [] };
}

export const reviewActionLabels: Record<ReviewAction, string> = {
  pr_ready: "PR ready",
  accept_findings: "Accept findings",
  agent_approved: "Agent approved",
  needs_you: "Needs you",
};
export const reviewWaitLabels: Record<ReviewWait, string> = {
  agent_review: "Agent reviewing",
  ci_fix: "CI fix queued",
  github: "Waiting on GitHub",
  rerun_queued: "Rerun queued",
};

/** Times the agent reviewer sends a card back to its implementer; the next request for changes goes to a person. */
export const maxReviewerSendBacks = 2;

/** A card still in progress at the send-back limit: the agent reviews it again, but a request for changes goes to you. */
export const atSendBackLimit = (
  card: Pick<Card, "status" | "reviewerSendBacks">,
): boolean =>
  (card.reviewerSendBacks ?? 0) >= maxReviewerSendBacks &&
  card.status !== "done" &&
  card.status !== "archived";

/**
 * How close a card is to the agent reviewer handing it to you: "Sent back 1/2", and at the limit what happens next.
 * Empty when the card was never sent back or its board has auto-review off (`reviewerSendBacks` is null).
 */
export const sendBackText = (
  card: Pick<Card, "status" | "reviewerSendBacks">,
): string => {
  const count = card.reviewerSendBacks;
  if (!count) return "";
  const text = `Sent back ${count}/${maxReviewerSendBacks}`;
  return atSendBackLimit(card)
    ? `${text} · next request for changes goes to you`
    : text;
};

/** A Review card you can act on now, rather than one an agent, CI or GitHub still has. */
export const needsYourReview = (card: Pick<Card, "status" | "reviewWait">) =>
  card.status === "review" && !card.reviewWait;

/** An agent reviewer approved the card; it waits only for your Approve, not for you to fix something. */
export const agentApproved = (
  card: Pick<Card, "status" | "reviewWait" | "reviewAction">,
) => needsYourReview(card) && card.reviewAction === "agent_approved";

/** The next step on a Review card you can act on, or "" while it is waiting or the step is not known yet. */
export const reviewActionText = (
  card: Pick<Card, "status" | "reviewWait" | "reviewAction">,
): string =>
  needsYourReview(card) && card.reviewAction
    ? reviewActionLabels[card.reviewAction]
    : "";

/** The label for a Review card's wait; a queued agent review says where it stands. */
export const reviewWaitText = (
  card: Pick<Card, "reviewWait" | "reviewQueue">,
): string =>
  card.reviewWait === "agent_review" && card.reviewQueue
    ? `Waiting for agent review (#${card.reviewQueue.position} of ${card.reviewQueue.of})`
    : card.reviewWait
      ? reviewWaitLabels[card.reviewWait]
      : "";

/** A running agent silent for this long is shown as quiet. Long tool calls (a test suite) can be quiet too. */
export const quietAfterMs = 5 * 60_000;

/**
 * Whether work is happening on the card right now: an agent is `working`, the card is `waiting` on something
 * outside Topiary, or a running agent has gone `quiet`. Null when nothing is in flight.
 */
export function cardActivity(
  card: Pick<Card, "status" | "lastActivityAt" | "reviewWait" | "reviewQueue">,
  now = Date.now(),
  quietAfter = quietAfterMs,
): "working" | "waiting" | "quiet" | null {
  if (card.status === "running")
    return card.lastActivityAt &&
      now - Date.parse(card.lastActivityAt) > quietAfter
      ? "quiet"
      : "working";
  if (card.status === "review" && card.reviewWait)
    return card.reviewWait === "agent_review" && !card.reviewQueue
      ? "working"
      : "waiting";
  return null;
}

/** A dependency is finished once it is Done or archived. */
const isFinished = (status: CardStatus) =>
  status === "done" || status === "archived";

/** Whether pickup leaves a blocked card waiting: an unstarted one does, but one with attempts has its worktree and may retry. */
export const waitsOnDependencies = (card: Pick<Card, "blocked" | "attempts">) =>
  card.blocked && card.attempts === 0;

/**
 * The cards this card still waits on, from the cards the caller already has. Only Today's list
 * leaves cards out, and only archived (finished) ones, so a missing dependency is skipped.
 */
export const waitingOn = <T extends Pick<Card, "id" | "status">>(
  card: Pick<Card, "blocked" | "dependsOn">,
  cards: T[],
): T[] =>
  card.blocked
    ? (card.dependsOn ?? [])
        .map((id) => cards.find((item) => item.id === id))
        .filter((item): item is T => !!item && !isFinished(item.status))
    : [];

/**
 * The search behind the command palette and the TUI's /: an item matches when its label and keywords hold every
 * word of the query. Labels that start with the first word come first; the rest keep their order.
 */
export const searchRank = <T extends { label: string; keywords?: string }>(
  items: T[],
  query: string,
) => {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return items;
  const found = items.filter((item) => {
    const text = `${item.label} ${item.keywords ?? ""}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const lead = (item: T) =>
    item.label.toLowerCase().startsWith(terms[0]) ? 0 : 1;
  return found.sort((a, b) => lead(a) - lead(b));
};

// What each status asks of you on Today. Statuses not listed (Triage, Ready, Archived) stay on their boards.
export const needsYouLabels: Partial<Record<CardStatus, string>> = {
  review: "Review",
  failed: "Failed",
  interrupted: "Interrupted",
};
export const needsYouStatuses = Object.keys(needsYouLabels) as CardStatus[];
const oldestFirst = (a: Pick<Card, "updatedAt">, b: Pick<Card, "updatedAt">) =>
  a.updatedAt.localeCompare(b.updatedAt);

/**
 * Review cards in the order the queue walks them: the longest-waiting first. Cards an agent, CI or GitHub
 * still has are left out until they need you.
 */
export const reviewOrder = (cards: Card[]) =>
  cards.filter(needsYourReview).sort(oldestFirst);

/**
 * Today's lists across every board, for the web page and the terminal alike. `attention` needs you (Review, then
 * Failed and Interrupted, oldest first); `approved` waits only for your Approve, so it stays out of attention;
 * `running` is in flight, an agent's review included; `finished` is Done since `since`, newest first.
 */
export function todaySections(cards: Card[], since: string) {
  const attention = cards
    .filter(
      (card) =>
        card.status in needsYouLabels &&
        (card.status !== "review" ||
          (needsYourReview(card) && !agentApproved(card))),
    )
    .sort(
      (a, b) =>
        needsYouStatuses.indexOf(a.status) -
          needsYouStatuses.indexOf(b.status) || oldestFirst(a, b),
    );
  const approved = cards.filter(agentApproved).sort(oldestFirst);
  const running = cards.filter(
    (card) =>
      card.status === "running" ||
      (card.status === "review" && card.reviewWait),
  );
  const finished = cards
    .filter((card) => card.status === "done" && card.updatedAt > since)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { attention, approved, running, finished };
}
