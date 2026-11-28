// Cards opened before the renames push `alice/<id>` or `bakery/<id>`, and GitHub closes a PR whose head branch is
// renamed. This module is the one place that knows the old branch names; once no open card is on one, inline
// `topiary/<id>`.
import { execFileSync } from "node:child_process";

/** The branches a card's PR may come from, newest name first. */
export const cardBranches = (cardId: string): string[] => [`topiary/${cardId}`, `alice/${cardId}`, `bakery/${cardId}`];

/**
 * The branch a card works on in `repo`: the first of `cardBranches` that exists there, locally or on origin, else
 * `topiary/<id>`.
 */
export function cardBranch(repo: string, cardId: string): string {
  const branches = cardBranches(cardId);
  const exists = (branch: string) => {
    try { execFileSync("git", ["-C", repo, "show-ref", "--quiet", "--", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`], { stdio: "ignore" }); return true; }
    catch { return false; }
  };
  return branches.find(exists) ?? branches[0];
}
