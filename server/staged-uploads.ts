import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Board, Card } from "./board.js";
import { attachmentPath } from "./attachments.js";
import type { StagedUpload as StagedUploadWire } from "../shared/api.js";

/** A staged upload as the API answers it, and the board's repository it was uploaded to. */
export type StagedUpload = StagedUploadWire & { repo: string };

/**
 * Files uploaded for a card that doesn't exist yet. The new-card dialog uploads them first, then the create that lists
 * their IDs moves them onto the card, so the card is made with its files by one request its idempotency key makes safe
 * to repeat. Files sit in `<root>/<id>/<name>`. An upload nobody claims expires; the server's startup sweep removes what
 * a restart left behind, since no attachment row names the uploads folder.
 */
export class StagedUploads {
  private items = new Map<string, StagedUpload & { at: number }>();
  constructor(private root: string, private ttlMs = 86_400_000, private now = () => Date.now()) {}

  /** Where to stream an upload's bytes before `add`. */
  path(id: string, name: string) { return join(this.root, id, name); }

  add(upload: StagedUpload) { this.items.set(upload.id, { ...upload, at: this.now() }); }

  /** Removes the uploads nobody claimed in time, and returns how many. */
  expire(): number {
    let removed = 0;
    for (const [id, item] of this.items) if (this.now() - item.at > this.ttlMs) { this.drop(id); removed++; }
    return removed;
  }

  /** The uploads one create lists: each named once, unexpired, and uploaded to the same board. */
  take(ids: string[], repo: string): StagedUpload[] {
    this.expire();
    distinctUploads(ids);
    return ids.map(id => {
      const item = this.items.get(id);
      if (!item || item.repo !== repo) throw new Error(`Upload ${id} is not waiting on this board; attach the file again`);
      return item;
    });
  }

  /**
   * Runs `create`, which moves each upload's file onto the card with `move` before it commits, so a file that can't be
   * moved makes no card. If `create` throws, every file it moved goes back, so the same draft can try again. Once it
   * returns, the card holds those files and nothing here moves them again: an upload folder that can't be removed is
   * left for the startup sweep.
   */
  attach<T>(create: (move: (upload: StagedUpload, to: string) => void) => T): T {
    const moved: { id: string; from: string; to: string }[] = [];
    let result: T;
    try {
      result = create((upload, to) => {
        const from = this.path(upload.id, upload.name);
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        renameSync(from, to);
        moved.push({ id: upload.id, from, to });
      });
    } catch (error) {
      for (const { from, to } of moved.reverse()) {
        try { renameSync(to, from); } catch { /* The file stays on the card's folder, where the startup sweep finds it. */ }
      }
      throw error;
    }
    for (const { id } of moved) this.drop(id);
    return result;
  }

  private drop(id: string) {
    this.items.delete(id);
    try { rmSync(join(this.root, id), { recursive: true, force: true }); } catch { /* The startup sweep removes it. */ }
  }
}

/**
 * Makes a card with these uploads attached in the card's own transaction, so it is made with every file or not at all:
 * a file that can't be moved, or any failure before the commit, leaves no card and puts the files back for a retry.
 */
/** A new card's uploads, each listed once. */
export function distinctUploads(ids: string[]): string[] {
  if (new Set(ids).size !== ids.length) throw new Error("uploads lists the same upload more than once");
  return ids;
}
export function createWithUploads(board: Board, staged: StagedUploads, dataDir: string, input: Omit<Parameters<Board["createCard"]>[0], "inTransaction">, uploads: StagedUpload[]): Card {
  return staged.attach(move => board.createCard({ ...input, inTransaction: made => {
    for (const upload of uploads) {
      board.addAttachment({ id: upload.id, cardId: made.id, name: upload.name, type: upload.type, size: upload.size });
      move(upload, attachmentPath(dataDir, { cardId: made.id, id: upload.id, name: upload.name }));
    }
  } }));
}
