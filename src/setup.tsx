import { useEffect, useState, type ReactNode } from "react";
import { Plus, RotateCw } from "lucide-react";
import { Badge, type Tone } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Bubble, Display, Figure, SmallPrint } from "./components/ui/drawn";
import { cn } from "./lib/utils";
import { api } from "./api.js";
import { trustModel } from "./confirm.js";
import { repoName } from "./repo-appearance.js";
import { Section, wide } from "./today.js";
import type { Board } from "./model.js";
import type { DoctorCheck } from "../shared/wire.js";
import topiaryLine from "./topiary-line.png";

const labels: Record<string, string> = {
  node: "Node",
  git: "Git",
  "git identity": "Git identity",
  pi: "Pi",
  "pi models": "Pi models",
  worktrunk: "Worktrunk",
  gh: "GitHub CLI",
  "data dir": "Data directory",
};
/** What each check is for, shown under its name so a passing row still says why it matters. */
const purposes: Record<string, string> = {
  "git identity": "Authors the commits on card branches.",
  pi: "The coding agent that works on each card.",
  "pi models": "Models Pi can use. Runs bill your model provider.",
  worktrunk: "Optional. Runs your repository's worktree hooks.",
  gh: "Needed only for GitHub pull request boards.",
  "data dir": "Holds the board database, worktrees and logs.",
};
const badges: Record<DoctorCheck["status"], [Tone, string]> = {
  pass: ["success", "Pass"],
  warn: ["warning", "Optional"],
  fail: ["danger", "Fix this"],
  info: ["neutral", "Info"],
};

/** A small, safe first card that works in any repository. */
export const sampleCard = {
  title: "Fix typos in the README",
  body: [
    "Fix spelling mistakes, typos and broken relative links in the repository's README. Change nothing else, and if there is no README, say so.",
    "",
    "Acceptance: the diff touches only the README, and every change fixes a clear error.",
  ].join("\n"),
};
// Short cards that passed on their first attempt cost $0.12 at the 10th percentile and $0.49 at the median on
// a long-running board, so a README fix sits at the low end. The card shows its real cost once the run ends.
const sampleCost = "About $0.10 to $0.50 in model tokens";

const link = "underline underline-offset-2 hover:text-ink";

/** Text with its web addresses as links that open in a new tab. */
function Linked({ text }: { text: string }) {
  return text.split(/(https?:\/\/[^\s),]+)/).map((part, index) =>
    index % 2 ? (
      <a
        key={index}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className={link}
      >
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** A fix with its `commands` set as code; one click selects a whole command to copy. */
function Fix({ text }: { text: string }) {
  return (
    <p className="markdown mt-1 text-sm text-ink">
      {text.split("`").map((part, index) =>
        index % 2 ? (
          <code key={index} className="select-all sm:whitespace-nowrap">
            {part}
          </code>
        ) : (
          <Linked key={index} text={part} />
        ),
      )}
    </p>
  );
}

function Checks({ checks }: { checks: DoctorCheck[] }) {
  return (
    <ul className="bg-paper">
      {checks.map((check) => {
        const [tone, label] = badges[check.status];
        return (
          <li
            key={check.name}
            data-check={check.name}
            className="border-b border-hairline py-2.5"
          >
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
              <span className="w-28 shrink-0 font-medium">
                {labels[check.name] ?? check.name}
              </span>
              <Badge tone={tone}>{label}</Badge>
              <span className="min-w-0 basis-full text-ink-muted [overflow-wrap:anywhere] sm:flex-1 sm:basis-0">
                {check.detail}
              </span>
            </div>
            {purposes[check.name] && (
              <p className="mt-0.5 text-xs text-ink-muted sm:pl-31">
                {purposes[check.name]}
              </p>
            )}
            {check.fix && check.status !== "pass" && (
              <div className="sm:pl-31">
                <Fix text={check.fix} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The first-run screen, shown while there are no boards: the doctor checks with their fixes, a repository
 * path, then a sample first card for the new board. `repository` is the Add repository form.
 */
export function Setup({
  board,
  repository,
  busy,
  onCreate,
  onSkip,
}: {
  /** The board just added here, which still needs its first card. */
  board: Board | null;
  repository: ReactNode;
  busy: boolean;
  onCreate: (card: typeof sampleCard) => void;
  onSkip: () => void;
}) {
  const [checks, setChecks] = useState<DoctorCheck[] | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    api<DoctorCheck[]>("/doctor")
      .then((items) => current && setChecks(items))
      .catch((err) => current && setError(String(err)));
    return () => {
      current = false;
    };
  }, [tick]);
  const failed = checks?.filter((check) => check.status === "fail").length ?? 0;
  // Nothing gets added or created until the checks, and their fixes, are on screen.
  const shown = !!checks || !!error;
  const say = !checks
    ? ""
    : failed
      ? `Fix ${failed === 1 ? "the failed check" : `the ${failed} failed checks`} first, or runs will fail.`
      : board
        ? "Try one small card first."
        : "All set. Which repository first?";
  return (
    // Clip, not hide: a hidden overflow is still a scroll container, which focus and scrollIntoView can shift sideways.
    <div className="@container relative min-h-[calc(100vh_-_var(--titlebar-h))] overflow-clip px-6 py-10 lg:pl-14">
      <Figure
        src={topiaryLine}
        label="Topiary"
        fade={["left"]}
        className={cn(
          "absolute top-8 -right-24 hidden h-[840px] w-[500px]",
          wide,
        )}
      />
      <SmallPrint>First run</SmallPrint>
      <Display className="mt-2">Set up</Display>
      {say && (
        <Bubble
          className={cn("absolute top-10 right-[300px] hidden w-[330px]", wide)}
        >
          {say}
        </Bubble>
      )}
      <Section
        title="Checks"
        count={!checks ? "…" : failed ? `${failed} to fix` : "all pass"}
      >
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
        {!checks && !error && (
          <p role="status" className="py-2.5 text-sm text-ink-muted">
            Checking Node, Git, Pi, Worktrunk, the GitHub CLI and the data
            directory…
          </p>
        )}
        {checks && <Checks checks={checks} />}
        <Button
          className="mt-3"
          disabled={!checks && !error}
          onClick={() => {
            setChecks(null);
            setError("");
            setTick((n) => n + 1);
          }}
        >
          <RotateCw aria-hidden /> Check again
        </Button>
      </Section>
      <Section title="Repository" count={null}>
        {board ? (
          <p className="border-b border-hairline py-2.5 text-sm">
            <span className="font-medium">{repoName(board.repo)}</span>{" "}
            <span className="font-mono text-ink-muted">{board.repo}</span>
          </p>
        ) : (
          <>
            <p className="mt-2 text-sm text-ink-muted">
              Enter the root of a Git repository with at least one commit. Paths
              starting with ~/ work.{" "}
              <a
                href={trustModel.href}
                target="_blank"
                rel="noopener noreferrer"
                className={link}
              >
                {trustModel.label}
              </a>
            </p>
            {shown ? (
              repository
            ) : (
              <p className="mt-2 text-sm text-ink-muted">
                Waiting for the checks.
              </p>
            )}
          </>
        )}
      </Section>
      {board && (
        <Section title="First card" count={null}>
          <div className="border-b border-hairline py-2.5">
            <div className="text-sm font-medium">{sampleCard.title}</div>
            <p className="mt-1 text-sm whitespace-pre-line text-ink-muted">
              {sampleCard.body}
            </p>
            <p className="mt-2 text-sm">
              {sampleCost}. It waits in Triage. Moving it to Ready can start a
              paid run right away if the board's auto pickup is on.
            </p>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <Button
              variant="main"
              disabled={busy || !shown}
              onClick={() => onCreate(sampleCard)}
            >
              <Plus aria-hidden /> Create card
            </Button>
            <Button variant="text" disabled={busy} onClick={onSkip}>
              Skip
            </Button>
          </div>
        </Section>
      )}
    </div>
  );
}
