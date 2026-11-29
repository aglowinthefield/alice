import type { Board, Run } from "./board.js";
import type { LiveActivity } from "./pi-events.js";

/**
 * One row of `GET /api/running`. `queued` rows have a null `startedAt`. `continues` says Topiary carries on with the card
 * by itself afterwards, so it is not waiting for you; only a PR draft written at Review, for the Approve dialog, has it
 * false.
 */
export type RunningItem = { kind: "run" | "review" | "draft" | "pr"; cardId: string; boardId: string; repo: string; title: string; startedAt: string | null; tool: string; queued: boolean; continues: boolean };

/** The schedulers' state at one moment; see `runningWork`. */
export type RunningSources = {
  runs: { run: Run; live: LiveActivity | null }[];
  reviews: { runId: string; cardId: string; tool: string }[];
  /** PR drafts, written or waiting for a drafting slot (`since` null). */
  drafts: { cardId: string; since: number | null; step: string }[];
  /** Cards the automatic pull request scheduler is opening, from its claim until the push settles. */
  opening: ReadonlySet<string>;
  /** Automatic pushes in progress (an automatic opening's, or one after an agent approval), with when each started. */
  pushing: ReadonlyMap<string, number>;
};

/**
 * What Topiary does on every visible board without the operator, for `topiary running`. Going now: runs, reviewer agents,
 * PR drafts and automatic pushes (`pr`). An automatic opening is one row in its current phase: queued while it waits
 * for a drafting slot, a PR draft while its draft is written, and `pr` once it pushes. Queued as well: hook fixes
 * waiting for a run slot, PR drafts waiting for a drafting slot, and cards waiting to have their PR opened
 * automatically. `tool` is the agent's latest tool call or a draft's latest step, "" before the first.
 */
export function runningWork(board: Board, { runs, reviews, drafts, opening, pushing }: RunningSources): RunningItem[] {
  const boards = new Map(board.listBoards().map(item => [item.repo, item.id]));
  const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
  const item = (kind: RunningItem["kind"], cardId: string, startedAt: string | null, tool: string, continues = true): RunningItem[] => {
    const card = board.getCard(cardId), boardId = card && boards.get(card.repo);
    return card && boardId ? [{ kind, cardId, boardId, repo: card.repo, title: card.title, startedAt, tool, queued: startedAt === null, continues }] : [];
  };
  const automatic = new Set([...opening, ...pushing.keys()]);
  const phase = (cardId: string) => {
    const pushed = pushing.get(cardId), draft = drafts.find(entry => entry.cardId === cardId);
    return pushed !== undefined ? item("pr", cardId, iso(pushed), "pushing")
      : draft?.since != null ? item("draft", cardId, iso(draft.since), draft.step)
      : item("pr", cardId, null, "");
  };
  return [
    ...runs.flatMap(({ run, live }) => item("run", run.cardId, run.startedAt, live?.tool ?? "")),
    ...reviews.flatMap(review => item("review", review.cardId, board.getAutoReviewJob(review.runId)?.startedAt ?? "", review.tool)),
    ...[...automatic].flatMap(phase),
    ...drafts.filter(draft => !automatic.has(draft.cardId)).flatMap(draft => item("draft", draft.cardId, iso(draft.since), draft.step, false)),
    ...board.listWaitingHookFixes().flatMap(card => item("run", card.id, null, "")),
    ...board.listAutoPullRequestCandidates().filter(({ card }) => !automatic.has(card.id)).flatMap(({ card }) => item("pr", card.id, null, "")),
  ];
}
