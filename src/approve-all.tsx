import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog.js";
import type { ApproveAllResult } from "./model.js";

/**
 * What Approve all did: the cards it merged and, when it stopped early, why and which cards it did not merge. Shown
 * after every run, since a search or a collapsed Done lane can hide the merges.
 */
export function ApproveAllReport({
  result,
  onClose,
}: {
  result: ApproveAllResult | null;
  onClose: () => void;
}) {
  // The last report stays rendered while the dialog animates closed.
  const [shown, setShown] = useState(result);
  if (result && result !== shown) setShown(result);
  const stopped = shown?.stopped;
  const merged = shown?.merged.length ?? 0;
  return (
    <Dialog open={!!result} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="w-[min(92vw,480px)]">
        <DialogTitle className="text-base font-semibold">
          {stopped
            ? `Approve all stopped at "${stopped.title}"`
            : `Approved ${merged} card${merged === 1 ? "" : "s"}`}
        </DialogTitle>
        <DialogDescription className="mt-2 text-sm text-muted-foreground">
          {stopped
            ? stopped.reason
            : "Every confirmed card merged into local main."}
        </DialogDescription>
        <CardList
          label={`Merged into main (${shown?.merged.length ?? 0})`}
          cards={shown?.merged ?? []}
        />
        <CardList
          label={`Not merged (${shown?.notMerged.length ?? 0})`}
          cards={shown?.notMerged ?? []}
        />
      </DialogContent>
    </Dialog>
  );
}

function CardList({
  label,
  cards,
}: {
  label: string;
  cards: { id: string; title: string }[];
}) {
  if (!cards.length) return null;
  return (
    <section aria-label={label} className="mt-4">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      <ul className="mt-1 space-y-0.5 text-sm">
        {cards.map((card) => (
          <li key={card.id}>{card.title}</li>
        ))}
      </ul>
    </section>
  );
}
