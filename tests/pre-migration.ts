import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * A database as the last release before migrations left it, with no migration ledger. Upgrade tests reshape it into
 * older versions and fill it with SQL rather than through Board, which would run every later migration on it first.
 */
export function preMigrationDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(join(import.meta.dirname, "fixtures", "pre-migration.sql"), "utf8"));
  return db;
}

/** A card row in that schema. Cards are created in the order given, a second apart. */
export function insertCard(db: DatabaseSync, card: { id: string; repo: string; status?: string; idempotencyKey?: string | null; priority?: number }): void {
  const count = (db.prepare("SELECT COUNT(*) AS n FROM cards").get() as { n: number }).n;
  const at = new Date(Date.UTC(2026, 9, 1, 0, 0, count)).toISOString();
  db.prepare("INSERT INTO cards (id, title, body, repo, status, source, createdAt, updatedAt, priority, idempotencyKey) VALUES (?, ?, '', ?, ?, 'manual', ?, ?, ?, ?)")
    .run(card.id, card.id, card.repo, card.status ?? "triage", at, at, card.priority ?? 0, card.idempotencyKey ?? null);
}
