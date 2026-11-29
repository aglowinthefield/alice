// Bounds and checks for a board's per-run limits, shared by the server (server/repo-limits.ts decides with them) and the
// board settings UI. Code in shared/ runs in the browser too.

/** A board's run time limit: the default and the range a person may set. The wrap-up warning comes 10 minutes before. */
export const runTimeoutMinutes = { default: 60, min: 15, max: 1440 } as const;

/** Throws unless `minutes` is a whole number of minutes in the allowed range. */
export function validateRunTimeoutMinutes(minutes: unknown): number {
  if (
    typeof minutes !== "number" ||
    !Number.isSafeInteger(minutes) ||
    minutes < runTimeoutMinutes.min ||
    minutes > runTimeoutMinutes.max
  )
    throw new Error(
      `Run time limit must be a whole number of minutes from ${runTimeoutMinutes.min} to ${runTimeoutMinutes.max}`,
    );
  return minutes;
}

/** Throws unless `limit` is null (off) or a USD amount from $0.01 to $10,000; returns it rounded to cents. */
export function validateRunCostLimit(limit: unknown): number | null {
  if (limit === null) return null;
  if (
    typeof limit !== "number" ||
    !Number.isFinite(limit) ||
    limit < 0.01 ||
    limit > 10_000
  )
    throw new Error(
      "Per-run cost limit must be off or between $0.01 and $10,000",
    );
  return Math.round(limit * 100) / 100;
}
