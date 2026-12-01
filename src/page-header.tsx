import type { ReactNode } from "react";
import { Display } from "./components/ui/drawn";

/**
 * A page's head, after Today: small print above the one display title, the page's controls at the title's right, and
 * small-print tallies below. Board, Statistics, Logs and Settings share it; Today lays out its own.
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
    <header className="px-6 pt-10 pb-6 lg:px-10">
      {above && (
        <div className="small-print flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-muted">
          {above}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <Display className="flex min-w-0 items-center gap-4 break-words">
          {title}
        </Display>
        {actions && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </div>
      {below && (
        <div className="small-print mt-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-ink-muted">
          {below}
        </div>
      )}
    </header>
  );
}
