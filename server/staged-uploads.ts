import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export type StagedUpload = { id: string; repo: string; name: string; type: string; size: number };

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
    if (new Set(ids).size !== ids.length) throw new Error("uploads lists the same upload more than once");
    return ids.map(id => {
      const item = this.items.get(id);
      if (!item || item.repo !== repo) throw new Error(`Upload ${id} is not waiting on this board; attach the file again`);
      return item;
    });
  }

  /**
   * Runs `create`, which moves each upload's file onto the card with `move`. Once `create` returns, those uploads are
   * used up. If it throws, every file it moved goes back, so the same draft can try again.
   */
  attach<T>(create: (move: (upload: StagedUpload, to: string) => void) => T): T {
    const moved: { id: string; from: string; to: string }[] = [];
    try {
      const result = create((upload, to) => {
        const from = this.path(upload.id, upload.name);
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        renameSync(from, to);
        moved.push({ id: upload.id, from, to });
      });
      for (const { id } of moved) this.drop(id);
      return result;
    } catch (error) {
      for (const { from, to } of moved.reverse()) {
        try { renameSync(to, from); } catch { /* The file stays on the card's folder, where the startup sweep finds it. */ }
      }
      throw error;
    }
  }

  private drop(id: string) {
    this.items.delete(id);
    rmSync(join(this.root, id), { recursive: true, force: true });
  }
}
