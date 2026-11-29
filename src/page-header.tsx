import type { ReactNode } from "react";
import { Display } from "./components/ui/drawn";

/**
 * A page's head, after Today: small print above the one display title, small-print tallies below it, and the page's
 * controls at the right. Board, Statistics, Logs and Settings share it; Today lays out its own around Topiary.
 */
export function PageHeader({
  title,
  above,
  below,
  actions,
}: {
  title: ReactNode;
  above?: ReactNode;
  below?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4 px-6 pt-10 pb-6 lg:px-10">
      <div className="min-w-0">
        {above && (
          <div className="small-print flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-muted">
            {above}
          </div>
        )}
        <Display className="mt-2 flex min-w-0 items-center gap-4 break-words">
          {title}
        </Display>
        {below && (
          <div className="small-print mt-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-ink-muted">
            {below}
          </div>
        )}
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      )}
    </header>
  );
}
