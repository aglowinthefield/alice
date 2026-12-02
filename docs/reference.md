# Topiary reference

The full feature reference. For an overview, see the [README](../README.md).

Topiary is a local kanban board that hands coding tasks to Pi agents, one Git worktree per card. Nothing reaches your `main` branch until you approve it, apart from an agent-approved [conflict repair](#conflict-repair-on-local-boards) and a pull request Topiary merges under **Merge automatically** (see [GitHub pull request mode](#github-pull-request-mode)).

New boards start with [unattended review](#unattended-review) on. On a GitHub pull request board, an agent reviewer's approval pushes `topiary/<card>` and opens a PR without you, and with **Merge automatically** on (the default) Topiary merges that PR once its checks pass; turn **Merge automatically** off in the board's settings to keep the merge manual, including for open PRs that already have agent approval. On a local board, an agent-approved conflict repair merges into local `main` without you. Apart from that, Topiary doesn't push, deploy, or write to an issue tracker unless you turn it on. PRs open only on GitHub pull request boards, and a board can opt in to pushing `main` after each local merge (see [Reviewing and merging](#reviewing-and-merging)).

```mermaid
flowchart LR
  you([You]) -->|browser| ui[Board UI]
  you -->|terminal| cli[topiary]
  ui --> server
  cli --> server
  server[Topiary server<br/>127.0.0.1:4317] --> db[(SQLite)]
  server -->|one per card| wt[Git worktree<br/>branch topiary/CARD_ID]
  server -->|spawns| pi[pi agent]
  pi -->|edits| wt
  wt -->|Approve and merge into local main| main[local main]
```

## Contents

- [Quick start](#quick-start)
- [Today](#today)
- [Card lifecycle](#card-lifecycle)
- [Dependencies](#dependencies)
- [Visualizer](#visualizer)
- [Reviewing and merging](#reviewing-and-merging)
- [GitHub pull request mode](#github-pull-request-mode)
- [Watching a run](#watching-a-run)
- [Automation](#automation)
- [CLI](#cli)
- [Boards and lanes](#boards-and-lanes)
- [Server, data, and restarts](#server-data-and-restarts)
- [Safety](#safety)
- [Development](#development)
- [Releasing](#releasing)

## Quick start

You need Node 24.10, Git, and [Pi](https://docs.pi.dev/latest/quickstart) 1.0.4 or newer as `pi` on your `PATH`, with a [model provider set up](https://docs.pi.dev/latest/providers).

```sh
npm install
npm run dev
```

Open http://127.0.0.1:5173.

`npm run dev` runs the server under a supervisor that owns ports 4317 and 5173 (the server listens on 14317 and Vite on 15173) and reloads the server when code changes. While the server or Vite is down, page loads on either port get a static status page with elapsed and typical restart time, which reloads when the server is back.

To run a single production server instead, run `npm run build && TOPIARY_SERVE_UI=1 npm start` and open http://127.0.0.1:4317. To keep it running in the background, see [Running as a service](#running-as-a-service).

Then:

1. Add a repository by entering its Git root, either an absolute path or a `~/` path. The repository needs at least one commit, because worktrees start from `HEAD`.
2. Create a card. New cards start in **Ready**; tick **Start in Triage** to hold one you're unsure of. To attach files, use **Attach files** or paste an image (such as a screenshot) into the form. A pasted screenshot is named `pasted-image-1.png`, `pasted-image-2.png` and so on. A paste that also has text, such as cells copied from a spreadsheet, pastes the text and attaches nothing.
3. Start it. Starting a run uses paid model tokens, and with auto pickup on, Topiary starts Ready cards itself within the board's limits.
4. When Pi finishes, the card moves to **Review**. Read the diff, then **Approve and merge into local main** (or **Approve and open PR** on a github-pr board) or **Request changes**.

Uncommitted or untracked files in your checkout don't appear in card worktrees.

## Today

Topiary opens on **Today**, which covers every repository at once. After you open a board, Topiary reopens on that board until you click **Today** in the sidebar again.

- **Since your last visit** gives a count of cards merged since you last opened Topiary, how many cards need you, and the last-24h cost across repositories.
- **Capture** adds a Ready card to the repository you pick, or a Triage card with **Triage** ticked. Topiary remembers the repository. From a terminal, `topiary add ...` does the same thing for the repository you're in.
- **Needs you** lists Review cards (longest-waiting first), then Failed and Interrupted cards. The sidebar shows the same count next to **Today**.
- **Review N cards** opens Review cards one at a time, oldest first. When a card leaves Review, either because you approved it or because it ran again, the next card opens. **Next card** skips ahead. Closing the card ends the queue.
- **Running** and **Finished since your last visit** list the rest. Click any card to open its details.

### Worktrunk hooks

If [Worktrunk](https://worktrunk.dev) is installed, Topiary runs your repository's creation hooks in each new card worktree before Pi starts. Use them to install dependencies or copy `.env` and other ignored files (`wt step copy-ignored`). Hooks live in `.config/wt.toml` in the repository, or in `~/.config/worktrunk/config.toml`.

- `pre-start` hooks run first, and Pi waits for them. If one fails, the attempt fails with the hook output in its transcript. Topiary removes the new worktree and branch so the next attempt runs the hooks again.
- `post-start` hooks start in the background, as they do under `wt switch`.
- Hooks run only when Topiary creates the worktree. Retries and conflict repairs reuse it without running them.
- Topiary passes `--yes`, so project hooks run without Worktrunk's approval prompt. Pi runs commands in the same worktree anyway.
- Topiary still picks the worktree path and handles review and merge itself. It doesn't call `wt switch` or `wt merge`.

## Card lifecycle

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Ready: you, an agent you directed, or a plan
  [*] --> Triage: follow-up, unnamed API caller, or --triage
  Triage --> Ready: approve
  Ready --> Running: start
  Running --> Review: Pi finished
  Running --> Failed: error or stop
  Running --> Failed: server died and Pi is gone
  Running --> Interrupted: server died and Pi may still run
  Interrupted --> Failed: release
  Failed --> Running: run again
  Review --> Running: request changes
  Review --> Done: approve and merge
  Review --> Done: close without merging
  Done --> Archived: archive
```

- **A finished run only reaches Review.** Only your approval, a pull request opened by unattended review merging on GitHub, or an agent-approved [conflict repair on a local board](#conflict-repair-on-local-boards) moves a card to Done.
- **Stop**, the run time limit (60 minutes unless the board's Limits settings change it, from 15 minutes to 24 hours) and the per-run cost limit all end a run as Failed. A run whose reported spend goes over its board's cost limit is stopped at once and fails on that, even if Pi settles or exits cleanly first; its error and tile say "Over cost limit" with what it spent, its attempt keeps the cost, and nothing retries it automatically. A run Topiary stops is Failed even if Pi answers by settling and exiting cleanly. On macOS and Linux, Pi runs in its own process group, and stopping a run signals the whole group, including tool processes Pi started. If the run hasn't closed 5 seconds later, Topiary kills the group. Ten minutes before the time limit, Topiary steers a run that is still going to stop starting new work, commit nothing, and write its report with evidence attached. A run that settles before the timeout keeps that report and reaches Review. Topiary loads `scripts/pi-wrap-up.mjs` into each run with `pi -e` to deliver the message, since Pi's JSON mode reads no input.
- **Close without merging** moves a Triage, Ready, Failed or Review card to Done, or from the CLI with `topiary close CARD_ID`. The dialog asks why: duplicate, wrong approach, not needed, superseded, or other with a note. One click on a reason closes the card, and **Close without a reason** skips it. The CLI takes `--reason duplicate` (or `wrong-approach`, `not-needed`, `superseded`, `other`) and `--note TEXT`. The reason shows in the card's history, and Statistics counts closes by reason, with closes from before reasons existed counted as not given. The worktree and branch stay, and **Reopen** returns it to Review. It never touches Linear or GitHub.
- **Mark done** closes a Triage or Ready card that never ran. An unrun Ready card can also go back to Triage.
- **Retries reuse the card's worktree and Pi session**, so Pi continues where it left off.
- **A timed-out run is continued, not restarted.** The attempt after a run timeout (Run again or pickup) resumes that run's Pi session with a short message, "You ran out of time on the previous attempt…", plus any review comments or feedback added since, instead of the whole task again. When the session file is missing, it starts a fresh session with the whole task and the last report instead. A continued session the provider rejects gets the fresh-session recovery below. Topiary learns where Pi keeps each session from `scripts/pi-wrap-up.mjs`. Other failures retry with the whole task in the same session.
- **A rejected session is recovered, not resumed.** When the provider answers HTTP 400 `invalid_request_error` about the `messages` array (for example `messages.103: role 'system' must precede an 'assistant' message`), the saved session replays the same history and fails every time. The run is marked as a provider failure, not a clean exit, and Run again refuses it (HTTP 409 `session_rejected`). Topiary starts one automatic recovery: a fresh Pi session in the same worktree, with the card's uncommitted edits, review comments, CI feedback and last report. A recovery that is rejected again stops; **Recover in a fresh session** on the card (or `topiary recover CARD_ID --yes`) tries again by hand. The old session file and run log are kept, and the card history records each recovery. Billing, authentication, other HTTP 400 errors and temporary errors (429, 5xx, network) are never recovered this way.
- **A run cut off by a server restart is released on its own when its Pi process is gone**, which is the usual case under systemd, since stopping the service stops its Pi processes too. The card moves to Failed and starts again once, waiting for a free run slot like any automatic start, so a restart never runs more agents than the board and machine limits allow. If the attempt before it was also cut off by a restart, the card stays in Failed for you.
- **Interrupted** means the server restarted while that run's Pi process may still be running. The card can't be retried until you check the worktree and release it, and Release refuses while the recorded PID still looks like the run's Pi. On Linux a PID counts only while its working directory is the run's worktree, so a PID the system reused for another process doesn't block release. Elsewhere any live process with that PID blocks it.
- **Reopen** returns a Done card to Review when its work was left unmerged in the worktree. If the card was already merged, it returns to Ready.
- **History** (Details tab, collapsed) lists every status change with its reason, plus agent-review verdicts and notes such as a failed restart after the reviewer sent a card back. Changes made before this existed show attempts and reviews only.
- **Restore to Done** brings an archived card back. **Archive** only changes the lane. Runs, worktrees, branches, and history stay.
- Only Done cards can be archived. To archive several at once, use **Select** in the Done lane.
- **Moving a Triage card to Ready** (its button, a drag, or a bulk move) checks the card's text first, since these are the cards reviewers send back most. A card that asks for something only a person can do (a physical device, screenshots or recordings by hand, staging or production, someone's sign-off) or never says what done looks like (no Acceptance section, checklist, or "should"/"must" sentence) shows its flags with **Edit** and **Ready anyway**. Nothing is blocked: **Ready anyway** moves it, **Edit** opens the card's edit form, and closing the dialog leaves it in Triage. Cards that already ran are not checked. The rules are plain text matching in `src/card-lint.ts`.
- **Drag a card** to move it to a lane its buttons could also reach: Triage ↔ Ready, an unrun card to Done, Ready or Failed to Running (this starts Pi and asks first if run confirmations are on), Done ↔ Archive. While you drag, valid lanes are outlined and the others fade. Review, Interrupted, and Reopen still go through the card's buttons, since they need a diff review or a worktree check.

## Dependencies

A card can depend on other cards on the same board. It doesn't start until every card it depends on is Done or archived, so its worktree is cut from a `main` that already has their work.

- A blocked card stays in Ready and shows **Waiting on N**. Its details list the cards it depends on, each linking to that card, and let you add or remove one. The cards it blocks show under **Needed by**.
- Automatic pickup skips blocked cards. They don't use a concurrency slot or the daily limit.
- Starting a blocked card from the UI, API, or CLI fails with an error naming the unfinished cards. Retrying a card that already has attempts isn't blocked, because it already has a worktree.
- When a card merges (Approve on a local board, or its pull request merging), Topiary brings each card in Review that depends on it up to date with `main` (`origin/main` on a pull-request board), so it doesn't conflict later. The card's work stays uncommitted, and anything staged stays staged. The branch fast-forwards, or gets a merge commit when it has commits of its own. A clean update queues agent review again. A card out of reviewer send-backs whose own changes are exactly as reviewed (the reviewed tree, merged cleanly onto the new main, equals the current one) keeps the reviewer's last hand-off instead of another review, and its history says so. A CI fix or conflict repair that merges newer main in and leaves the card's own changes as they were does the same, and that kept hand-off does not count as an agent review in Statistics or metrics. A manual retry is always reviewed, and a review that failed is never kept. On a local board a conflict goes to an automatic [conflict repair](#conflict-repair-on-local-boards). A local file Git ignores that main now tracks changes nothing and shows as the usual merge conflict, with **Fix conflict with Pi**. A card with an agent review or an approval in progress is updated once that finishes, and then reviewed again. On a pull-request board, an agent approval given while the card waits for that update opens no pull request; the review on the updated card does. Cards with an open pull request are left alone, since GitHub already checks them against main.
- Topiary rejects a card depending on itself, on a card from another board, or on a card that would create a cycle.
- If a card you depend on is gone from the database, Topiary drops that dependency on startup.
- The API takes `dependsOn: [ids]` when creating a card, `POST /api/boards/:board/cards/:id/dependencies` with `{ "dependsOn": id }`, and `DELETE .../dependencies/:dependsOn`. Card JSON includes `dependsOn` and `blocked`.
- Done means Topiary's own Done. If a card's work reaches `main` some other way, such as a squash-merged PR you `git pull`, Topiary doesn't notice, and a started card can't be marked Done by hand. Remove the dependency with `undepend` instead.

## Visualizer

**Visualizer** under a repository in the sidebar draws that board's cards as a dependency graph, with each card pointing at the cards that depend on it. Colors and motion show state: a working card pulses, a blocked one is dashed, a done one is solid.

- Hover a card to trace its whole chain, upstream and downstream. Everything else dims.
- Click a card to open its details over the graph, the same panel the board uses. Escape closes it. Drag to pan, scroll to zoom, `f` or double-click to fit.
- The header counts cards per state and has the **Done** filter. **Relevant** (the default) keeps finished cards only while an unfinished card still depends on them. **All** and **Hide** do what they say. The legend sits in the corner of the graph.
- Without WebGL, the graph is drawn as plain SVG from the same layout, with the same colors and labels but no animation.
- The graph updates from the same 2 s card poll as the board. The **Glow** control only applies to the WebGL view.

## Reviewing and merging

The Review diff shows what the card changed since its branch split from `main`, including unignored files the agent didn't commit. Newer work on `main` doesn't show up as deletions.

The diff toolbar switches between unified and split layouts and picks a syntax theme (Topiary, GitHub, One, Catppuccin, Solarized, Gruvbox, Rosé Pine, or Vitesse). Each theme has a light and a dark variant that follows Topiary's theme. This browser remembers both choices.

To request revisions:

1. Select a line, write a comment, and add it as a draft.
2. Click **Request changes** to submit the drafts. Topiary starts the next attempt right away, and Pi gets your comments in its prompt. If the attempt can't start (Topiary is restarting, say), the card says why; click **Run again** once it can.

Drafts must be submitted or removed before you can approve. Comments stay as history on later diffs, where their line positions may have moved.

When you approve:

```mermaid
flowchart TD
  A[Approve and merge into local main] --> B{Card's work or merge base changed<br/>since the diff loaded?}
  B -->|yes| R[Refuse: refresh the diff]
  B -->|no| C[Commit all unignored changes<br/>on the card branch]
  C --> D[Merge with current main<br/>in a temporary worktree]
  D --> E{Conflicts or<br/>whitespace errors?}
  E -->|conflicts| F[Card shows the conflicting files<br/>and Pi starts a conflict repair]
  F --> J{Agent reviewer approves and<br/>only conflicting files changed?}
  J -->|yes| D
  J -->|no, or after 3 repairs| G[Card waits in Review:<br/>Fix conflict with Pi, or resolve it yourself]
  E -->|whitespace errors| G
  G --> A
  E -->|no| H[Fast-forward main]
  H --> I[Done]
```

In the repository's settings, **Push main to origin after merging** (local-merge boards, off by default) runs `git push origin main` after the fast-forward. If the push fails, the card stays Done and its History says why.

- Manual approval doesn't run tests or CI, and doesn't push.
- Topiary commits and merges as you: your Git `user.name` and `user.email`, signed if your config signs commits (`commit.gpgsign`). Only a repository with no name or email configured gets `Topiary <topiary@localhost>` in its place.
- Your own uncommitted edits on `main` stay in place. Git refuses a merge that would overwrite them.
- A conflict at Approve starts an automatic repair run, which can merge without a second Approve. See [Conflict repair on local boards](#conflict-repair-on-local-boards).
- **Fix conflict with Pi** starts a new attempt in the card's worktree. Pi may merge `main` into the card branch and commit there, but must not touch `main`.
- After a conflict fix you start yourself, you review the result again before it merges.
- If approval fails in another way, **Withdraw approval** unlocks the card for revision. It never removes commits or worktrees. If `main` has already moved, Topiary refuses and asks you to inspect.
- Diffs over 200 files or 2 MB can't be approved in Topiary. Binary files need checking in the worktree.
- If you merge a card's branch into `main` yourself, Topiary notices on its next tick and marks the card Done. This only applies when the worktree is clean and the merge actually changed `main`.

## GitHub pull request mode

A board integrates either locally, where Approve merges into local `main`, or through GitHub pull requests, where a card is Done only when its PR has merged on GitHub and the merge commit is on `origin/main`.

The default depends on the repository. When you give a board a GitHub remote link (`https://github.com/OWNER/REPO`), Topiary asks GitHub whether `main` accepts direct pushes: `gh api repos/OWNER/REPO/rules/branches/main` for rulesets, then `gh api repos/OWNER/REPO/branches/main/protection` for branch protection. If a ruleset requires a pull request or a merge queue, or branch protection requires pull request reviews, the board switches to **GitHub pull requests**. Otherwise it stays **Local merge**. The board's settings show what Topiary found.

- **Your choice wins.** Once you pick a mode under Integration in the board's settings, or with `topiary board --integration local|github-pr`, Topiary never changes it.
- **Protected main on a local board.** If a board is on Local merge, `main` only accepts pull requests, and you haven't chosen Local yourself, Approve refuses and points you to the Integration setting. Merging locally would leave local `main` ahead of GitHub with no way to push. Pick **GitHub pull requests**, or click **Keep Local merge** (or run `topiary board --integration local`) to merge locally anyway. Boards that already had a GitHub remote are checked once when the server starts. That check only records protection; it doesn't change their mode.
- **When Topiary can't tell.** If `gh` is missing, isn't signed in, or can't read the rules (branch protection needs admin access unless a ruleset already answered), the mode is left as it was, local Approve works as before, and the board's settings say why. The check runs again the next time the server starts or the remote changes.

Add a repository as a board from the terminal with `topiary board-add [PATH]` (the current directory by default).

To switch by hand, pick **GitHub pull requests** under Integration in the board's settings, or run `topiary board --integration github-pr`. Either way, the repository's `origin` must be that GitHub repository, and its default branch must be `main`.

[`gh`](https://cli.github.com) is required. If `gh` is missing or `gh auth status` fails, the board shows the error and Topiary does nothing on that board: no PR polling, no fetch, no automatic pickup. It never falls back to local detection. Set `TOPIARY_GH_BIN` to use a different `gh` binary.

What changes in this mode:

- **New card worktrees** start from a freshly fetched `origin/main`, not from the local checkout's `HEAD`.
- **Approve and open PR** opens a dialog with a draft title and body to edit, then commits the reviewed changes on `topiary/<card>`, pushes that branch to `origin`, and runs `gh pr create` with them. Topiary appends a footer naming the card and its `--key` when it has one, plus the run summary. If the repository has a pull request template (`.github/PULL_REQUEST_TEMPLATE.md`, also at the root or in `docs/`) or a semantic-PR title check (an `amannn/action-semantic-pull-request` workflow, or `.github/semantic.yml`), Pi drafts the title and body from them, the card, the run output, and the diff. The drafting run has no tools and uses the board's review model. Otherwise the draft is the card title and description, and no agent runs. A title that fails the check's types or scopes is refused before anything is pushed. Nothing merges locally. If the branch already has an open PR, Approve pushes the new commits to it and leaves its title and body alone. `gh` errors appear on the card word for word. Pi is still told never to push or open PRs. Your Approve is the authorization (or the agent reviewer's approval, with unattended review on). Topiary comments on the PR at each turning point: when it pushes an update (and whether a person approved it or it was an automatic CI fix), when it sends the card back for failing CI, and when it gives up after the fix-run limit. A CI fix run may also add or remove labels on its own PR, edit its description, and comment to explain why, for checks that a label or description line satisfies.
- **Getting ready at Review.** When a run reaches Review, Topiary drafts the PR title and body and runs the repository's hooks on the work while you review it, so Approve only pushes. It commits the work on `topiary/<card>` (pre-commit and commit-msg hooks run), then runs the pre-push hook on that commit with `git push --dry-run`, which pushes nothing. It checks one card at a time per repository. If you approve exactly that commit, Topiary pushes with `--no-verify`. If the work changed since, or Topiary couldn't run the check, the hooks run on Approve as before. A hook that refuses the work at Review goes back to the implementer right away, as a refused push does, up to 2 times in a row; after that the card waits for you. A hook that rewrites files (a formatter) changes the diff under review. Boards with auto-review or automatic pull requests skip this, since they push at Review anyway. A new attempt stops a check that's still running.
- **Linking a PR.** Topiary finds a card's PR by its `topiary/<card>` branch. If your branch naming differs, attach the PR link on the card, or run `topiary pr CARD_ID URL` (`off` clears it). A linked PR is only watched; Topiary doesn't push to it.
- **Polling.** About once a minute per board, Topiary makes one `gh pr list` call for the board's Review cards:
  - **Open:** the card stays in Review and shows the PR number and checks state. The button becomes **Approve and update PR #N**, which pushes new reviewed work to that PR.
  - **Open with failing CI:** once the failed checks have finished (and the rest have too, or 10 minutes have passed), Topiary sends the card back to Pi with each failed check's name, link, and the tail of its `gh run view --log-failed` log. When the fix run reaches Review, the next sync pushes it to the same PR without waiting for Approve, unless you've left review comments on it. Runs you start yourself still wait for Approve, and the PR still needs its normal review to merge. Each pushed commit is sent back once, only when the card worktree is clean and holds that commit, and at most 3 times per card; after that the card shows why it stopped. Cancelled and action-required checks are shown but not sent back, and only the newest run of each check counts. If CI passes before the fix run starts, the failures are dropped. A linked PR (one Topiary doesn't push to) is never sent back. Neither is a draft PR, since many repositories skip CI on drafts; the card says so, and marking the PR ready lets the next sync send it back unless it is waiting on a reviewer handoff.
  - **Merged:** Topiary fetches `origin` and checks that the merge commit is an ancestor of `origin/main`. If it is, the card moves to Done and the merge is recorded. If not yet, the card stays in Review and Topiary checks again next time.
  - **Closed without merging:** the card goes to Needs you with the reason.
- **Cleanup.** After a card is Done, Topiary removes its worktree and local branch (with `wt remove` when Worktrunk is installed). Squash merges aren't ancestors of the branch, so the branch is force-deleted, but only after GitHub has confirmed the merge. A worktree with uncommitted changes, or a worktree or branch with commits the merged PR head lacks, is kept, and the card's History says why.
- **Retries.** When you rerun a card whose committed branch is behind `origin/main` and hasn't been pushed, Topiary rebases it onto `origin/main` before Pi starts. If the rebase conflicts, the attempt goes to Needs you and the branch is left as it was. Cards in Review are never rebased, because that would change what you reviewed.
- **Requesting changes from the PR.** A comment on an open PR that starts with `/topiary` sends the card back to Pi with the comment as requested changes. So does a submitted review (Request changes or Comment) whose summary starts that way (`@topiary` is not used: it would notify an unrelated GitHub account): its inline comments go along, with their file and line. Only the repository's owner, members and collaborators count; anyone else's comment is ignored, and Pi is told these are requests to weigh, not orders. Topiary replies on the PR. Each comment is sent once, comments from before Topiary first looked at the PR are not replayed, and a linked PR (one Topiary doesn't push to) is never sent back. It is sent only when the card worktree is clean and holds the PR head; until then the request waits. Unlike a CI fix, the new attempt waits for your Approve before it is pushed. Topiary reads comments on its normal sync (every minute).
- **Automatic pull requests.** In the repository's settings, **Open pull requests automatically** (pull-request boards, off by default) pushes `topiary/<card>` and opens the PR as soon as a run reaches Review, drafting the title and body as Approve does, without waiting for you. Its PR comment says no person reviewed the push. Only runs that finish after you turn it on are pushed, and only a card's first PR (later pushes still need Approve, apart from CI fixes). If the draft needs a person, or the push or `gh` fails, the card stays in Review with the reason in its History. A pre-push hook refusal goes back to the implementer; after three automatic attempts on one card, it waits for Approve. With auto-review on, the two combine: the agent reviewer goes first and never blocks the PR. Its approval opens the PR; a request for changes reruns the card (waiting for a free slot if the repository is at its run limit); and a card it hands to a person, or that is out of reruns, gets a PR ready for review with the findings first in its description. Topiary still shows **Needs you** and pauses automatic CI and conflict fixes for that attempt. Request changes with `/topiary` or merge on GitHub. Neither needs a preliminary Approve in Topiary.
- **Unattended review.** With auto-review on, an agent approval does what Approve does: Topiary drafts the title and body the same way, pushes `topiary/<card>`, and opens the PR (or updates the open one). Its PR comment says the agent reviewer approved the push and no person reviewed it. The card then waits on GitHub and goes Done when the PR merges. If the draft needs a person (the title fails the semantic-PR check, or drafting fails), or the push or `gh` fails, the card stays in Review for you. A pre-push hook refusal goes back to the implementer, as it does after Approve. See [Unattended review](#unattended-review).
- **Merging automatically.** In the repository's settings, **Merge automatically** (pull-request boards, on by default) lets GitHub sync merge a card's PR without you. Upgrading turns this on for existing boards except those whose checkout path ends in `/silk-remix` (or `\silk-remix` on Windows). The exception uses the directory name, not the GitHub remote. Runs from before the upgrade have no recorded approved tree or push SHA, so they cannot merge on old evidence. It merges only when all of these hold: the agent reviewer approved the card's latest attempt at the exact tree of the PR head, you ticked every check it left for you, the head is the commit Topiary pushed for that attempt (a push that found GitHub already at that commit doesn't count), and the card's worktree and branch have nothing beyond that head. GitHub must also report, live, that the PR targets `main` at that head with no conflict and passing combined checks. A re-push after the approval, a commit someone else pushed, a hand-off you approved, or a head with no checks doesn't merge. Topiary checks the board and card again after its last lookup, just before it runs `gh pr merge --squash --match-head-commit <head>`, and no run starts on the card while the merge runs. It never uses `--admin`, so branch protection and required reviews still apply. It comments on the PR that it merged it and why only after GitHub confirms its squash merge. If `gh` reports the PR was already merged, Topiary treats it as your merge and claims nothing. If `gh` refuses, or exits without merging (it queued the PR, say), the reason stays on the card while that head is open, Topiary doesn't try that head again, and the PR waits for you as before. Only a new commit Topiary pushes that meets every condition gets another automatic attempt, so merge a refused head yourself. A branch that requires a merge queue is always left for you. While main's latest commit fails its combined checks, automatic merging pauses on that board, and the board's banner names the commit. It resumes only when a newer commit on main, one built on the failed commit, passes: a rerun that turns the same commit green, rolling main back to an older green commit, or a newer commit whose checks are still running keeps the pause.
- Local merge detection is off for these boards.

### Keeping local main current

In this mode the main checkout is never a workspace. Every card works in its own worktree, so local `main` should always be clean and at or behind `origin/main`. On each sync, and right after a card goes Done, Topiary runs `git fetch origin --prune` and then `git merge --ff-only origin/main` in the main checkout.

Main only ever fast-forwards. If it has uncommitted changes, has local commits, has diverged, or isn't checked out, Topiary doesn't reset, rebase, stash, or force anything. It shows the problem on the board and pauses automatic pickup there until a later sync succeeds. Untracked files don't block the sync unless the fast-forward would overwrite them.

### Cards merged locally before the switch

A card approved while the board used local merge is Done, but its work may only be on local `main`. Board settings list these cards (Done, merged by Topiary, approved commit not on `origin/main`). On a GitHub pull request board each has **Publish as PR**, also shown on the card. It pushes the approved commit to `topiary/<card>`, opens the PR the same way Approve does, clears the local merge record, and moves the card back to Review. The card goes Done again when the PR merges and reaches `origin/main`.

Publishing is refused when the approved commit sits on top of other local merges that `origin/main` lacks, since they would ride along in the PR. Publish the earlier card first, or rebase the card branch onto `origin/main` yourself. A plain push is used, so an existing `topiary/<card>` on GitHub with other commits is never overwritten.

Publishing doesn't touch local `main`. Once every local commit on `main` is a Topiary card merge whose work is on `origin`, Topiary offers to reset `main` to `origin/main`. It saves the old tip as `topiary-recovery/<sha>` first and resets only after you confirm that tip. It won't offer the reset if `main` isn't checked out, has uncommitted changes, or holds any other commit, and `git reset --keep` refuses rather than overwrite untracked files.

### Not detected

- **Reverts after merge.** Once a card is Done, Topiary doesn't watch for its PR being reverted.
- Force-pushes that rewrite `origin/main` after a card is Done.
- PRs merged into a branch other than `main`. They never reach `origin/main`, so the card stays in Review.

## Watching a run

Each attempt in a card's **Attempts** list shows:

- The agent that ran it as `provider/model`, for example `anthropic/claude-…` or `openai-codex/gpt-…`. The board card shows the latest run and review agents.
- A transcript: assistant text, plus one line per turn with tool counts, failures, and changed files. Tool arguments and results aren't stored. Pi's own session has the full conversation.
- Its cost, as reported by Pi on each assistant message. Hover it for input, output, and cache token counts. Attempts from before Topiary tracked usage show `—`, not `$0.00`. The heading shows the card's total across all attempts and agent reviews.
- The worktree path, with **Copy path**. Failed attempts have **Copy error** instead, which copies a prompt you can paste into an agent: card, repo, worktree, error, and the end of the output.

The clock on a card counts completed Pi turns across attempts. Older runs show an estimate marked with `~` or `?`.

A card that has run more than once shows an amber attempt count, in every lane including Done and Archive, so cards that needed rework stand out. The **Attempts** list in card details starts with the attempt count and the number of review rounds, meaning reviews that ended in **Request changes**.

Provider errors show only their HTTP status. Pi's stderr goes to the server console, not the board, because it can contain request details.

## Automation

Both features are set per repository. Automatic pickup is opt-in and off by default. Unattended review is on for boards added after it became the default, and off on older boards unless you turned it on; adding a board never changes an existing board's setting. Both can start paid Pi runs, and both need the server to keep running.

The board header shows **Last 24 hours**: the cost of attempts and agent reviews that are running or finished in the last 24 hours.

### Automatic pickup

The server starts Ready cards for you, highest priority first, then oldest first. Priority is a whole number from -100 to 100 (default 0); `low`, `normal`, `high` and `urgent` are shorthands for -10, 0, 50 and 100. Set it when you create or edit a card, or from its details. Lanes list higher-priority cards first, and a card with a non-zero priority shows the number in its footer, warmer the higher it is.

- **Concurrency:** 1 to 4 runs at once (default 2). Manually started runs count toward it.
- **Agents at once, all boards:** card runs and agent reviews on every board share this many slots, since each ends with the repository's tests. Automatic (the default) is a quarter of the CPU cores, at least 2. Set it in **Settings > General** or with `topiary agents N|auto`. Automatic work (pickup, reviewer send-backs, CI, hook and conflict fixes, agent reviews) waits for a slot. A run you start yourself counts toward the limit but always starts.
- **Limits:** the daily limit, the daily cost budget, the per-run cost limit and the agent reviewer's diff caps are spend limits. They apply only when the board's **Limits** switch is on, which is off by default, so a development board runs unthrottled. Turn it on in the board's settings or with `topiary limits on`; the stored values are kept while it's off. Concurrency, the loop guards (reviewer and hook send-backs, CI-fix runs, conflict repairs, automatic retries) and the board's run time limit always apply. A run takes the time and cost limits in force when it starts. All of them are decided in `server/repo-limits.ts`.
- **Daily limit** (when limits are on): 1 to 99 automatic starts in any rolling 24 hours (default 6), or 0 for no limit (`--limit off` in the CLI). At the limit, pickup waits and the board shows when the next slot opens. **Reset start limit** starts a new window and may start runs immediately.
- **Daily cost budget** (when limits are on): optional, off by default. When the board's last-24h cost reaches it, pickup waits and the board says why. Pickup resumes as older spend leaves the window, or when you raise or clear the budget. Running work isn't stopped, and manual starts still work. Cost comes from Pi's own pricing, so it's an estimate and can overshoot by whatever runs were already in progress.
- **Failed runs:** a card whose automatic run fails waits in Failed, and pickup carries on with the other Ready cards. Pickup never restarts a failed card, except for the automatic retry of a provider error.
- **Pauses:** pickup pauses on a startup error or an authentication or billing refusal from the provider (which would fail every card), and the board shows why. Turn it back on once you have dealt with it.
- Turning pickup off stops new starts. Runs already in progress keep going.

### Unattended review

A separate Pi agent reviews finished cards without you. On a local board an approved card waits for your **Approve**, and on a [GitHub pull request](#github-pull-request-mode) board Topiary opens the PR, and merges it only under the conditions of [Merge automatically](#github-pull-request-mode). The one exception is an automatic [conflict repair on a local board](#conflict-repair-on-local-boards), which merges into local `main` once the reviewer approves it.

```mermaid
flowchart LR
  A[Run reaches Review] --> C[Separate Pi reviewer<br/>runs the repo's checks itself]
  C -- request_changes --> S[Sent back to the implementer<br/>at most twice]
  C -- approve, local board --> H[Waits for your Approve]
  C -- approve, pull-request board --> P[Pushes and opens the PR]
  P -. Merge automatically, checks pass .-> M[Merges the PR]
  C -. needs a person or unclear verdict .-> H
```

- It's set per repository and is on for a board you add, with `topiary board-add` or in the UI. To turn it off, open the repository's edit (pencil) dialog and click **Turn off unattended review**; the same button turns it back on. Re-adding an archived board keeps the setting it had.
- Topiary only considers runs that reach Review after review was turned on: for a new board, after you added it.
- After an agent sends work back, the next reviewer checks the earlier findings, the card's requirements, and the repository's invariants. If those checks pass and no human judgment is needed, its instructions are to approve and list other findings as follow-ups in the review reason. Topiary does not create cards for them.
- Failed reviews aren't retried.
- The reviewer reads the repository's `AGENTS.md`, `CLAUDE.md` and review instructions and runs the checks they ask for itself, instead of sending the card back for missing proof. Checks only a person can do, such as device runs, screenshots or staging access, leave the card for you.
- When it hands a card to you, or approves work a person should still try, the reviewer can list up to 8 checks only a person can do. They show as checkboxes under **Checks for you** on the card's Overview and Reviews tabs. Ticks are saved on that attempt, so a new attempt starts with a fresh list. A re-review of the same attempt, such as one after a restart, replaces the list and clears its ticks. A tick made on a list that has changed since you opened it, by another tick or a re-review, is refused and the card reloads the current list. `topiary show` prints them with `[x]` for ticked.
- Turning the setting off stops a review in progress from opening a PR.
- **Approve N** in the Review lane header of a local board (or `topiary approve-approved`, then `topiary approve-approved --yes`) approves every agent-approved card, oldest first. It asks first, naming the count; the CLI's `--yes` approves exactly the cards its preview listed, and if they changed it shows the difference and merges nothing. It then approves the cards one at a time with the normal Approve, which also checks each card's work is what the agent reviewed. It stops at the first card that conflicts, fails or changed since the agent reviewed it, and lists the cards that merged and those that did not. Nothing about the run is kept on the server: if it is interrupted, the cards it approved are ordinary approvals and the rest wait in Review. Cards that aren't agent-approved are left alone, and it isn't offered on boards where Approve can't merge locally.
- The reviewer is a full Pi agent in the card's worktree, with the same tools, extensions, skills, and context files as a card run. It can read code and run builds or tests, and runs locally with your permissions. It's told not to change anything; if the work changes during review, the card is left for you.

### Conflict repair on local boards

On a local board, a card that conflicts with `main` goes back to Pi without you, as a pull request's conflict does. Pi merges `main` into the card branch, resolves what is mechanical, and commits the merge there. It runs a ciFix=2 repair run, the same kind a pull-request board uses.

- **When it starts.** Approve hits a conflict, or another card merges into local `main` and this card, waiting in Review, would now conflict. After every merge into local `main` (Approve, a merge Topiary notices you made yourself, or a pull request merging), Topiary checks each card in Review against the new `main` with `git merge-tree`, which changes no files. A card that merges cleanly is left alone. A card with an approval or agent review in progress is checked against the `main` of that moment once it finishes.
- **Limits.** A repair waits for a free agent slot like other automatic work, and the card shows **Rerun queued** meanwhile. A card gets at most 3 automatic repairs, counted with its pull-request repairs. Each version of the card's work is sent once, so a repair that changed nothing is not retried. After that, the card stays in Review under **Merge blocked by conflicts** for you.
- **Merging without Approve.** The repaired card merges into local `main` as Approve would when all of these hold:
  - unattended review is on, and still on, unchanged, when the review ends;
  - the agent reviewer approves the run Topiary started for the repair, without listing checks for a person. A run you start yourself, or one whose queued start you cancelled, never merges this way;
  - the merge Topiary prepares differs from the original work merged with the same `main` only in files that conflicted. That covers edits Git would carry into a file `main` renamed since.

  If any condition fails, the card waits in Review for your Approve, and its History says why. If the agent reviewer asks for changes to a repair, Topiary does not start another run: the findings wait on the card for you.
- A card caught in Review this way can reach `main` without any Approve from you, since the agent reviewer approves the repaired card as a whole.

## CLI

The CLI talks to the running server's HTTP API, so it goes through the same checks as the UI.

```sh
npm run topiary -- add fix the flaky login test [--priority 80]
npm run topiary -- doctor
npm run topiary -- boards
npm run topiary -- cards [--all] [--watch]
npm run topiary -- running [--watch]
npm run topiary -- tui
npm run topiary -- create --title "..." --body "..." [--key KEY] [--priority -100..100|low|normal|high|urgent] [--after CARD_ID]...
npm run topiary -- show CARD_ID
npm run topiary -- depend CARD_ID --on CARD_ID
npm run topiary -- undepend CARD_ID --on CARD_ID
npm run topiary -- edit CARD_ID [--title "..."] [--body "..."]
npm run topiary -- archive CARD_ID...
npm run topiary -- restore CARD_ID
npm run topiary -- stats
npm run topiary -- ready CARD_ID [--yes]
npm run topiary -- triage CARD_ID
npm run topiary -- start CARD_ID... --yes
npm run topiary -- recover CARD_ID --yes
npm run topiary -- runs CARD_ID
npm run topiary -- conflicts
npm run topiary -- approve-approved [--yes]
npm run topiary -- pickup [on|off|reset] [--concurrency 2] [--limit 6] [--budget 5|off] [--yes]
npm run topiary -- board [--integration local|github-pr]
npm run topiary -- pr CARD_ID [URL|off]
npm run topiary -- backup
npm run topiary -- restore-backup FILE
```

- `doctor` runs setup checks and prints `PASS`, `WARN` or `FAIL` for each, then a count; it exits 1 if any check fails. A tool check that fails or warns ends with `fix:` and the command or step that fixes it. The setup screen, shown while there are no boards, runs the same tool checks on the server's machine (`GET /api/doctor`); requests share one run, reused for 3 seconds after it ends. It checks Node 24.10 or newer, git and its committer identity, `pi` (1.0.4 or newer; an older Pi fails) and its model list, with links to Pi's install and provider docs when either fails, Worktrunk (optional), `gh` sign-in (a failure only on boards using GitHub pull requests), the data directory and its lock, whether the server answers, and each board's repository and integration or pickup errors. The server line comes right after the versions and says which instance you reached and whether it's local or remote. Against a non-loopback `TOPIARY_URL` it checks only the server and boards, since tools and paths are on the server's machine, and names each board `<host>:<path>`. After the checks come `INFO` rows that never pass or fail: the CLI's path, every `TOPIARY_*` variable the CLI sees (names containing `TOKEN`, `SECRET`, `KEY`, `PASSWORD`, `WEBHOOK` or `ENDPOINT` print as `set (hidden)`), and what the server reports about itself: host, active runs, agent models, telemetry and whether a Discord webhook is set. A remote server's own environment variables stay on its machine. `--json` prints the checks.
- `add` is quick capture: the words after it become the title of a new Ready card. It takes the same `--body`, `--priority`, `--source` and `--triage` as `create`.
- New cards start in Ready, since a card you type, a plan task you accept and a card an agent such as Hermes files are already decided. Follow-ups, which an agent suggests at the end of a run, start in Triage, and so do cards from an API caller that names no `source` or key prefix, since nothing says who decided them. `--triage` (`"triage": true` in the API) starts any card in Triage. Plan tasks wait on the tasks they depend on, and auto pickup's concurrency, daily start and budget limits still decide when a Ready card runs.
- Without `--board`, commands use the board whose repository contains your current directory. Outside every repository, they use the only board, or ask for `--board ID|PATH` if you have several. Add `--json` for full API responses.
- Commands that can start paid runs need `--yes`: `start`, `pickup on`, `pickup reset`, and `ready` on a board with pickup enabled.
- `add` and `create` don't ask for `--yes`, but on a board with pickup enabled the Ready card they make can start a paid run as soon as a slot is free. Add `--triage` to keep the card in Triage, where pickup never starts it.
- `ready` runs the same check as the board's Move to Ready (see [Card lifecycle](#card-lifecycle)). A flagged card is listed with its flags and stays in Triage; repeat with `--yes` to move it anyway, and the flags still print to stderr. In `tui`, `r` on a flagged card lists the flags and asks `y/N`. The API is `GET /api/boards/BOARD/cards/CARD/ready-check`, which returns `{ flags }` and moves nothing.
- `create --key KEY` makes re-runs safe. If the board already has a card with that key, in any status including archived, the CLI prints that card instead of creating another. Keys are unique per board and up to 200 characters. The API takes the same value as `idempotencyKey` and returns 200 for an existing card, 201 for a new one. Capture and the new-card dialog, on the web and in the iOS app, send a key with every create, so trying again after a lost reply returns the card the first try made instead of a second one, which with pickup on would be a second paid run. They repeat a key only while the draft is unchanged. If you edit the title, description, priority, lane, board, or files before trying again, they first send the old key to `POST /api/boards/BOARD/resolve-create` as `{ "idempotencyKey": KEY }`, before any file uploads. It answers `{ card }`: the card that key made on that board, or `null` after closing the key, so a create under it that is still on its way gets 409 `card_changed` and makes no card. A removed board still answers, since it keeps its cards, and a closed key stays closed when you change the board's repository path. If the settlement's own reply is lost, the next try settles again first, even with the original fields back. If the first try made a card, they name it and the lane it is in now, and keep your edited draft open; trying again adds it as another card. Otherwise the edited draft goes out under a new key, and its files upload to the board it now targets.
- `create --source NAME` (also on `add`) records where the card came from; the CLI sends `cli` when you leave it out. An agent should give its own name, such as `hermes`. The API takes the same value as `source`: a lower-case name of up to 40 letters, digits, dots, dashes or underscores. An API caller that sends none gets the source its `idempotencyKey` prefix implies (`hermes:`, `plan:`, `follow-up:`), otherwise `api`. Topiary itself records `ui`, `plan` and `follow-up`, and callers can't claim `manual` or `plan`. Cards made before sources existed say `manual` unless their key prefix named their path. The card's Details tab shows the source.
- `cards` on a terminal prints the board's lanes with the web board's badges (failure reason, Your turn, quiet, retries, PR). Archive and all but the 5 newest Done cards need `--all`; `--watch` redraws every 2 seconds, scrolls with `j`/`k` when the board is taller than the terminal, and quits with `q`. Piped, it prints one tab-separated line per card: ID, status, priority, attempt count, review rounds, and title.
- `running` covers every board at once, laid out for a pane about 40 columns wide: the runs, agent reviews, PR drafts and automatic PR openings going now (card, repository, kind, time so far and the agent's current tool, or a draft's latest step; an automatic opening is one row, a PR draft while its draft is written and "opening PR" once it pushes), then the cards waiting for you (Review cards that are your turn, Failed and Interrupted, as Today lists them, leaving out cards Topiary is still handling: a queued start, a refused push waiting for a run slot, or a pull request it is about to open or opening; a card whose automatic open failed comes back), then how many will start without you (Ready cards pickup will start: on boards with pickup on and no integration error, and not waiting on an unfinished dependency before a first attempt; queued starts, hook fixes waiting for a run slot, agent reviews in line, PR drafts waiting for a drafting slot, and cards waiting for their pull request to be opened, including one waiting for a drafting slot). A long repository name is shortened before the time or the tool is. `--watch` redraws every 2 seconds; in a pane too short for everything, the three counts stay pinned at the top and the list scrolls with `j`/`k`, the arrow keys, space and `b`, or `g` and `G`. Piped, each item is one tab-separated line, with tabs and line breaks in titles turned into spaces: `running KIND CARD REPO ELAPSED TOOL TITLE`, `waiting CARD REPO STEP TITLE`, then `queued TOTAL runs:N reviews:N drafts:N prs:N`. A server error prints on one line; under `--watch` the last list stays up, laid out again when the pane is resized. `--json` prints `{ active, waiting, queued }`; the API behind the first part is `GET /api/running`, which marks what waits with `queued: true`, and with `continues: false` a PR draft written at Review for the Approve dialog, whose card still waits for you.
- `tui` draws the web app across the whole terminal. A sidebar (on terminals 140 columns or wider, or with `b`) numbers the boards: `1`–`9` open one and `0` opens Today, which lists what's running, what needs you and what's approved on every board, as on the web. It opens on Today when you have several boards and didn't pick one with `--board` or the current directory. The board header shows its spend in the last 24 hours and its merge conflicts. A board has lanes side by side, a tile per card with its title and one live fact (the running tool, a failure reason, what it waits on), and empty or off-screen lanes as thin strips with their counts. `h`/`l` or the arrows move between lanes and `j`/`k` within one; enter opens the card over the board with its description and latest attempt, and tab shows every attempt. `/` finds a card by its title or id, as the web's command palette does: on the board you're on, or on every board from Today. ↑/↓ pick a match and enter opens it, moving the board's selection to it. `o` opens it in the browser and `?` lists every key. The mouse works too: a click selects a card, a board in the sidebar, a Today row, a dialog tab or a key in the footer, a second click on a card opens it, a click outside a dialog closes it, and the wheel scrolls. Hold Shift to select text while the TUI has the mouse. `s` starts or reruns, `x` stops, `a` approves, accepts findings or updates an open PR, `R` recovers, and `r`/`t` move between Ready and Triage. Paid runs, merges and stops ask for `y` first. Opening a new pull request needs its drafted title and body, so the TUI sends that to the browser.
- `show` prints a card's title, status, repository, description, each attempt's status, agent and error, the latest auto-review verdict and its checks for you, and the cards it depends on and that depend on it, each with its status.
- `create --after CARD_ID` makes the new card depend on that card. Repeat it for several. `depend` and `undepend` add or remove one dependency on an existing card. See [Dependencies](#dependencies).
- `edit` changes a card's title, description, or both. `--body ""` clears the description. You can't edit a running card.
- `archive` follows the same rules as the UI: it accepts only Done cards, and if any card isn't Done, nothing is archived. `restore` moves one archived card back to Done.
- `stats` prints the board's card count in each lane and its pickup state.
- `start` takes several cards and starts each one separately. `runs` shows each attempt's error, so you can find failed attempts and retry them. It also shows each attempt's and review's tokens and cost, and the card total. `runs --json` prints `{ cardId, total, runs, reviews }`.
- `open [CARD_ID]` opens the board, or one card, in your browser (`$BROWSER`, else the system opener) and prints the URL. A card ID may be the 8-character prefix. `--print` only prints it, and so does a shell with no display.
- `agents [N|auto]` shows or sets how many agents run at once across all boards.
- `limits [on|off]` shows the board's spend limits, or turns them on or off.
- `pickup` shows the last-24h cost and any budget. `--budget` sets the daily cost budget in USD, and `--budget off` clears it.
- The CLI can't approve merges.
- `board [--integration local|github-pr]` shows the board and switches its integration mode. `pr CARD_ID [URL|off]` shows, attaches, or clears a card's PR link. See [GitHub pull request mode](#github-pull-request-mode).
- To use a different server, set `TOPIARY_URL` or `TOPIARY_PORT`. To get `topiary` on your `PATH`, run `npm link`. `topiary help` lists the commands, and `topiary help COMMAND` shows one command's options. On a terminal the output is laid out in coloured columns (`NO_COLOR` turns the colour off); piped, it stays tab-separated.

### Herdr plugin

`herdr/` is a [Herdr](https://herdr.dev) plugin (Herdr 0.9.5 or later, Linux and macOS) that keeps `topiary running --watch` beside your work. Herdr has no sidebar placement, so its **Toggle Topiary** action opens the view as a split to the right of the focused pane, narrows it to 40 columns, and closes it again on the next toggle. `q` or Ctrl-C in the view closes it too, and two toggles at once take turns rather than open two views. Each Herdr session (`herdr --session NAME`) toggles its own view. If `topiary` can't start, the pane stays open on the error until you press Enter.

It runs `topiary` from your `PATH` (`npm link` in your checkout puts it there) with Herdr's environment, so set `TOPIARY_URL` there if your server isn't on `127.0.0.1:4317`. To install it from your checkout:

```sh
herdr plugin link ~/code/topiary/herdr
```

or from GitHub with `herdr plugin install aglowinthefield/topiary/herdr`. Then run the action once with `herdr plugin action invoke toggle --plugin topiary`, pick **Toggle Topiary** from Herdr's command bar, or bind `toggle` to a key in Herdr's config.

## Boards and lanes

- Topiary expands `~`, stores the canonical Git root, and shows the absolute path.
- To fix a board's path, edit the board. Its cards move only if none has run yet, because attempts keep their worktrees in the original repository.
- **Remove repository** hides a board without deleting anything, attached files included. Add the same repository again to restore it.
- Topiary never deletes cards, so a card's attached files stay in `<data dir>/attachments/<card>` until you delete the attachment or purge an archived card's attachments (below). At startup Topiary removes files that no attachment points to, such as an upload cut off by a crash.
- A lane with no cards stays collapsed and can't be expanded. A lane holding only Done or archived cards starts collapsed, and any lane can be collapsed by hand, even with active cards. Manual choices last until you reload the page.
- Card descriptions support common Markdown: headings, emphasis, lists and task lists, quotes, code, and `http`, `https`, or `mailto` links. Card details render it, and board cards show a plain-text preview. Raw HTML appears as text and is never rendered.
- In **Settings**, you can turn on a confirmation before each run and choose whether card details open as a popup or a side panel.
- Each repository can have an optional `http` or `https` remote link, such as its GitHub page. Set it with the pencil button next to the repository (Edit repository). It appears below the board heading. The link itself is only a link; pushing is the separate opt-in setting below.

### Pi models

Topiary starts Pi for three kinds of runs. Each can use its own model and thinking level:

- **Card runs**: normal runs and, unless the repository sets Card retries, retries.
- **Conflict fixes**: runs that repair a merge conflict.
- **Agent review**: the reviewer used by [unattended review](#unattended-review).

Set global defaults in **Settings → Pi models**. To override them for one repository, use **Pi models** in its Edit repository dialog. A blank field inherits: the repository value comes first, then the global value, then the default in your Pi settings. Model and thinking level inherit separately, so a repository can change only the model and keep the global thinking level.

A model is a Pi model pattern such as `anthropic/claude-sonnet-4-5` or `openai-codex/gpt-5.5`. Topiary passes it as `--model`, and the thinking level as `--thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`). It only passes flags you set. The model field suggests the models `pi --list-models` reports. Topiary caches that list for 10 minutes. A change applies to runs that start after you save it. Retries keep their Pi session but use the current model.

A repository can also set **Card retries**, a model ladder for card runs: a card's first attempt uses the Card runs model, and every later attempt (after a failure, a send-back, or a CI, hook or comment fix) uses the Card retries model. A blank Card retries thinking level keeps the Card runs level. Leave Card retries blank to run every attempt on Card runs. It is per repository only and does not change conflict fixes, agent review or PR drafts. The attempt history shows which model each attempt used.

## Server, data, and restarts

- The server listens only on `127.0.0.1` and has no authentication. Don't expose it on a network.
- Data and worktrees live in `~/.local/share/topiary/`. To change this, set `TOPIARY_DATA_DIR`. You can also set `TOPIARY_PORT`, `TOPIARY_PI_BIN` to use a different `pi` binary, and `TOPIARY_WT_BIN` to use a different `wt` binary. Set `TOPIARY_WT_BIN=` (empty) to turn off Worktrunk hooks. Paste a URL into **Webhook** in Settings and Topiary posts a message to it when a run finishes. The **JSON** format posts `{ event, title, detail, card: { id, title, repo }, run: { id, attempt, status, cost } }`, where `event` is `run.finished` for a card ready for review (`detail` is the run summary) or `run.failed` (`detail` is the error). The **Discord** format posts the same message as a Discord embed, for a Discord channel webhook. A run you stop with **Stop** finishes as failed and is posted; a run cut off by a server restart is interrupted and is not. The URL is a secret: Settings hides it. Any `http` or `https` URL without a username or password is accepted, so anyone who can reach the server can point it elsewhere. When Settings has no webhook, `TOPIARY_DISCORD_WEBHOOK_URL`, then `ALICE_DISCORD_WEBHOOK_URL`, still applies in Discord format, with a warning at startup; both go away in the next release. Agents don't inherit `TOPIARY_DISCORD_WEBHOOK_URL` or `ALICE_DISCORD_WEBHOOK_URL`, and wherever an agent, a command or a person repeats the webhook, its token, or an environment value of 12 or more characters whose name contains `TOKEN`, `SECRET`, `KEY`, `PASSWORD` or `WEBHOOK`, Topiary writes `[redacted]` instead: in its log, in the text it stores for display (only the Settings row keeps the webhook), in push progress, a chat's live transcript and PR drafts, and in pull request titles, bodies and comments. Streamed text holds back an end that could be the start of a secret until the next chunk arrives. **Notify this browser when a card needs you** in Settings turns on Web Push for that browser: a notification when a card becomes your turn in Review (nothing else, such as the agent reviewer or GitHub CI, still holds it) or fails, even with no Topiary tab open. Clicking one opens the card. At most once a day, and only when some Review card has sat there longer than its board's **Days in Review before a card is stale** (board settings, 3 by default, 0 for off), a digest lists those cards and opens Today, where each has Approve, **Run again on current main** (a run that first brings the work up to date with main) and Close; the board marks them **Stale**. Each browser turns it on separately, it needs HTTPS or localhost (see [HTTPS on a tailnet](#https-on-a-tailnet)), and cards that already needed you are not replayed. Brave needs **Use Google services for push messaging** turned on (Settings → Privacy and security); without it, and in Chromium builds without Google services, subscribing fails with "push service error". The server checks every 10 seconds and keeps its push key in `push-vapid.json` in the data directory. Set `TOPIARY_TELEMETRY_ENDPOINT` to an OTLP/HTTP endpoint to show an opt-in Settings toggle for anonymous usage counts; nothing is sent without both. [docs/telemetry.md](telemetry.md) lists every field. Set `TOPIARY_METRICS=1` to serve Prometheus metrics on `/metrics` for your own scraper; [docs/metrics.md](metrics.md) lists them.
- On Windows, Topiary finds `pi`, `wt` and `gh` through `PATH` and `PATHEXT`, and runs npm's `pi.cmd` shim as `node cli.js`. Repository paths can be `C:\\code\\app` or `~\\code\\app`. Data lives in `%USERPROFILE%\\.local\\share\\topiary`. A run's **Stop** and its run timeout end Pi and every process Pi started: Topiary starts Pi through Windows PowerShell (`powershell.exe` from System32, built into Windows), which puts it in a job object that nothing can leave, so a program that asks to break away from its job fails to start there. An auto-review verification command runs under `cmd.exe`, so write it for that shell.
- The new-card dialog uploads its files before the card exists, as raw bodies to `POST /api/boards/:board/uploads?name=` (the same form as attachment uploads), then lists the returned IDs in the create's `uploads`. The card is made with its files in its lane by that one request, so pickup can't start it before its files are there, and closing the dialog mid-upload leaves no card. An upload is claimed once, by a card on its own board; one nobody claims is removed after a day or at the next startup. The files move onto the card, and the card is read back, before its transaction commits, so a file that can't be moved or a failed read makes no card, and nothing moves the files off a card once it is saved.
- Files attached to cards and discussion messages live in `<data dir>/attachments/<card id>/`. Clicking an image thumbnail opens it in a lightbox: the arrow keys, the side buttons or the thumbnail strip step through the other images in the same list, **Full size** shows the image at its natural size (scroll to pan), and **Open original** opens the file in a new tab. Cmd- or Ctrl-click on a thumbnail still opens the file in a new tab directly. Deleting an attachment removes its file. Archiving a card or removing its board keeps the files, because both can be undone. To reclaim the space, use **Purge attachments** on an archived card or `topiary purge-attachments CARD_ID... --yes`. It deletes the card's folder and its attachment records, and it cannot be undone, even if you restore the card.
- Agents keep evidence as attachments too. A work run's prompt tells the agent to save screenshots and other generated files with `topiary attach CARD_ID FILE... --board ID` instead of reporting `/tmp` paths. The command reads each file as the agent's own user, uploads it through the normal attachment route (nothing leaves Topiary), and prints a markdown line such as `![before.png](/api/boards/…/cards/…/attachments/…)` to paste into the report. The report shows attached images inline and falls back to a link when a file is missing. Only Topiary's own attachment and chat-image URLs render as images; a local path in report text is never read. In a GitHub pull request body or comment, Topiary rewrites those relative links to plain text saying the file is kept in Topiary, because screenshots are never published to GitHub. A work run's agent gets `TOPIARY_RUN_ID` in its environment, and `topiary attach` sends it, so Topiary records which run saved each file. The Review tab shows the files from the run under review above the diff, and its images open at natural size. Files saved before run IDs were recorded appear there, under **Linked in this run's report**, only when that run's report links them on the same card.
- Only one server can own a data directory, which it locks with `server.lock`. If the PID in the lock is no longer running, the next server takes over the lock.
- Before a start applies any migration, Topiary copies the database to `<data dir>/backups/topiary-<schema version>-<UTC time>.sqlite`, where the schema version is the database's `PRAGMA user_version`. The pending migrations run in one transaction, so if one fails none is applied, the database file is left as it was, and the server refuses to start with an error that names the copy. `topiary backup` takes a copy the same way at any time, even while the server runs, and prints its path. Only the newest five copies are kept. `topiary restore-backup FILE` replaces the database with a copy; stop the server first, since it refuses while the server holds the lock. It copies the current database to `backups/` before replacing it, and the next start migrates an older copy to the current schema.
- **Stop** ends a run and marks it Failed. Runs time out after their board's run time limit, 60 minutes by default.

In `npm run dev`, code changes don't kill running agents. This matters because approving a Topiary card changes Topiary's own server code:

```mermaid
sequenceDiagram
  participant S as dev supervisor
  participant B as Topiary server
  participant P as running Pi agents
  Note over S: server file changes,<br/>for example after a merge
  S->>B: drain
  B->>B: refuse new runs and reviews, pause pickup
  P-->>B: runs and the agent review in progress finish on their own
  B->>S: drained
  S->>B: restart with the new code
```

If the server stops during an agent review anyway (a crash, or stopping `npm run dev`), the review is queued again when it starts. A second interruption of the same review leaves the card for you.

A run you start while the server drains is queued and starts after the restart. If the board's run limit is full by then, for example because a run cut off by the restart took the slot to try again, it waits for a free slot instead of being dropped.

If the server crashes, the supervisor restarts it after 1 second, backing off to 30 seconds while it keeps failing. A file change restarts it immediately. Stopping `npm run dev` stops running agents.

The browser takes UI changes from a merge as hot updates, so the board and an open card stay where they were. When Vite has to reload the page instead, each tab reopens its own view, repository and open card.

## Hosting on another machine

By default the server binds to 127.0.0.1 and only accepts local `Host` and `Origin` headers. To run it on an always-on box, put it on a private network such as Tailscale (Topiary has no login of its own):

```sh
topiary service install --host <tailnet IP>
```

Then add `TOPIARY_ALLOWED_HOSTS=topiary,topiary.example.ts.net` to `~/.config/topiary/topiary.env` and run `topiary service restart`.

`TOPIARY_HOST` is the bind address (prefer the tailnet IP). `TOPIARY_ALLOWED_HOSTS` lists extra hostnames, without ports, accepted in `Host` and `Origin`. From another machine, `TOPIARY_URL=topiary.example.ts.net TOPIARY_ALLOW_REMOTE=1 topiary ...` reaches it. Like the desktop and iOS apps, an address without a scheme tries HTTPS, then HTTP, and one without a port uses 4317. Repository paths and merges are on the server's disk.

### HTTPS on a tailnet

Browsers only allow notifications, service workers and installing the page as an app on HTTPS or localhost, so a server reached at `http://<tailnet IP>:4317` can't use them. `tailscale serve` adds HTTPS with the tailnet's own certificate, reachable only from the tailnet:

```sh
tailscale serve --bg --https=443 http://<tailnet IP>:4317
```

Then open `https://<machine>.<tailnet>.ts.net`. Add that name to `TOPIARY_ALLOWED_HOSTS`; Topiary accepts HTTPS origins for allowed hosts, so nothing else changes. Serve on a port Topiary isn't using: when `TOPIARY_HOST` is the tailnet IP, `--https=4317` collides with Topiary's own listener on that IP and the TLS handshake fails. `tailscale serve status` lists what is served, and `tailscale serve --https=443 off` removes it. The plain HTTP address keeps working for the CLI and the apps.

**Logs** in the sidebar (`g l`) shows the server's own console output: warnings, errors, and a debug line for each API request that fails. It keeps the last 5,000 lines in memory and starts empty after a restart. Every line also goes to `logs/topiary.log` in the data directory, rotated at 10 MB with 3 old files kept.

### Running as a service

`topiary service install` runs this checkout in the background: a systemd user service on Linux, or a launchd agent on macOS. It starts at login, restarts after a crash, and checks for updates every 2 minutes. It builds the UI first if `dist/` is missing.

- Settings go in `~/.config/topiary/topiary.env`. Install creates the file once with `TOPIARY_SERVE_UI=1` and `TOPIARY_HOST` (`--host`, default `127.0.0.1`) and never overwrites.
- `topiary service restart` applies a changed env file. It waits for active runs to finish, as an update does.
- `status` and `logs` show the server's state and its last 200 log lines. `stop` and `uninstall` end active runs at once, so they need `--yes`. Uninstall keeps the env file and the data directory.
- On Linux the service starts at login. To start it at boot and keep it running after logout, run `loginctl enable-linger`; install says so when it is off.
- The unit records where node, npm, `pi`, `wt`, `gh` and git are. After moving any of them, run install again. `topiary doctor` fails while the recorded npm is missing.
- Install rewrites `~/.config/systemd/user/topiary.service`. Keep your own changes in drop-ins under `topiary.service.d/`.
- Windows has no `service` command yet. Start `npm start` from Task Scheduler at logon instead.

### Keeping a hosted server up to date

`npm start` has no file watcher. The service's update check runs `scripts/update.sh` every 2 minutes, which only fetches `origin/main`.

When the fetch brings new commits, a notice in the bottom-left corner says how many and opens their subjects as a changelog. **Update and restart** runs `scripts/update.sh install` (fast-forward `main`, `npm install`, build the UI into `dist-next`). The server then refuses new runs, pauses pickup, waits for active runs and the agent review to finish, and exits. Until then it keeps serving the UI that matches its own API; the restarted server moves `dist-next` over `dist`. When every pending change is UI-only (under `src/`, `public/` or `index.html`, outside the modules the server imports, plus tests and docs), the server installs them by itself within 30 seconds of the fetch (the button reads **Update interface** if you get there first): it swaps the new build over `dist` at once without draining or restarting, keeps the old build's chunks so open pages still work, and open pages offer **Reload**. Updates that need a restart install by themselves the same way when no run, agent review, pull request draft or chat turn is going; otherwise they wait for you to ask, since the restart pauses new runs until the active ones finish. Run it under a service manager that restarts it, such as a systemd user unit with `Restart=always`. A server under `npm run dev` never updates itself.

## Safety

Pi runs with the Topiary server account's files and credentials, and Topiary doesn't sandbox it. The [trust model](security.md) lists what a run can read and write, the commands Topiary runs, what leaves the machine, what Topiary stores, and when it pushes.

- Pi is told not to commit, push, or publish during a run. **That instruction isn't a sandbox.** Only run agents on repositories you trust.
- Topiary sets `IMPRESSION_SESSION` on every Pi process it starts. Card runs get `read`: Impression, if installed, gives them memories but never uploads their transcripts. Reviewers, PR drafts and chat topics get `off`, so a reviewer judges from the card, the diff and the repository alone. Chats and card discussions run Pi as you would.
- Every run, retry, pickup, and review can spend model tokens. Topiary records the tokens and cost Pi reports. A daily cost budget stops automatic pickup, and a per-run cost limit stops a run that spends more than it. Both apply only while the board's Limits switch is on; the run time limit always does.

## Development

```sh
npm test
npm run build          # runs format:check, lint, knip (dead code), tsrs, and vite build
npm run format         # fixes formatting in the covered frontend files
```

The formatter check covers the board, card details, review, attempts, usage, API, and model modules. It doesn't cover server or test files yet.

Tests use a fake offline `pi` and temporary Git repositories. They don't call a model or touch repositories you've added to Topiary.

### Next

- Read-only Linear import into local cards, keyed by issue ID. Topiary won't write to Linear.
- Better process identity checks for interrupted runs on macOS and Windows, beyond PID liveness. Linux already checks the process's working directory.
- External CI before approval and automatic card creation.

## Releasing

From a clean checkout of `main`, run `npm run release -- 0.2.0`. It sets that version in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`, adds a `CHANGELOG.md` section from the merge commit subjects since the last `v*` tag, commits, and creates the tag `v0.2.0`. It doesn't push.

Review the commit, then `git push origin main v0.2.0`. Pushing the tag runs `.github/workflows/release.yml`, which creates a GitHub release using that changelog section as its notes.
