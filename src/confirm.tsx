import { useEffect, useState } from "react";
import { Button } from "./components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog.js";

export type ConfirmOptions = {
  /** Dialog heading; defaults to "Are you sure?". */
  title?: string;
  /** Names the confirm button. When set, browsers get the in-page dialog too, since their own box can only say OK. */
  confirmLabel?: string;
  /** Styles the confirm button as destructive and focuses Cancel instead. */
  destructive?: boolean;
  /** A link under the message. Browsers get the in-page dialog too, since their own box can't show one. */
  link?: { href: string; label: string };
};

/** docs/security.md: what a run can read and write, what leaves the machine, and when Topiary pushes. */
export const trustModel = {
  href: "https://github.com/aglowinthefield/topiary/blob/main/docs/security.md",
  label: "What a run can do on this machine",
};

type Ask = ConfirmOptions & {
  message: string;
  resolve: (ok: boolean) => void;
  /** The control that asked, focused again on close. Radix returns focus only to a DialogTrigger, which this dialog has none of. */
  returnTo: HTMLElement | null;
};
let listener: ((ask: Ask) => void) | undefined;

/**
 * Ask before a risky action. Browsers use their own confirm box. The desktop app's webview
 * cannot show one (window.confirm silently returns false there), so it gets an in-page dialog,
 * as does any ask that names its confirm button.
 */
export function confirmAction(
  message: string,
  options: ConfirmOptions = {},
): Promise<boolean> {
  const inPage =
    "desktop" in document.documentElement.dataset ||
    !!options.confirmLabel ||
    !!options.link;
  if (!inPage || !listener) return Promise.resolve(window.confirm(message));
  const returnTo =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  return new Promise((resolve) =>
    listener?.({ ...options, message, resolve, returnTo }),
  );
}

/** Asks before starting paid Pi runs, linking the trust model. */
export function confirmRun(message: string, confirmLabel = "Start run") {
  return confirmAction(
    `${message} Pi runs with the Topiary server account's files and credentials.`,
    { confirmLabel, link: trustModel },
  );
}

/** Mount once near the root; it shows the dialog that confirmAction opens in page. */
export function ConfirmHost() {
  const [ask, setAsk] = useState<Ask | null>(null);
  // The last ask stays rendered while the dialog animates closed.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    listener = (next) => {
      setAsk(next);
      setOpen(true);
    };
    return () => {
      listener = undefined;
    };
  }, []);
  const answer = (ok: boolean) => {
    if (!open) return;
    ask?.resolve(ok);
    setOpen(false);
  };
  return (
    <Dialog open={open} onOpenChange={(open) => !open && answer(false)}>
      <DialogContent
        className="w-[min(92vw,440px)]"
        // Radix closes only the top layer on Escape, and can rank a non-modal side panel above this dialog.
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          answer(false);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (ask?.returnTo?.isConnected) ask.returnTo.focus();
        }}
      >
        <DialogTitle className="text-base font-semibold">
          {ask?.title ?? "Are you sure?"}
        </DialogTitle>
        <DialogDescription className="mt-2 text-sm text-muted-foreground">
          {ask?.message}
        </DialogDescription>
        {ask?.link && (
          <a
            href={ask.link.href}
            target="_blank"
            rel="noreferrer"
            className="mt-2 inline-block text-sm text-primary underline underline-offset-2"
          >
            {ask.link.label}
          </a>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button
            variant="secondary"
            autoFocus={!!ask?.destructive}
            onClick={() => answer(false)}
          >
            Cancel
          </Button>
          <Button
            autoFocus={!ask?.destructive}
            variant={ask?.destructive ? "main" : "main"}
            onClick={() => answer(true)}
          >
            {ask?.confirmLabel ?? "Continue"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
