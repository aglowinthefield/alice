# Automation

Both features are set per repository. Automatic pickup is opt-in and off by default. Unattended review is on for boards added after it became the default, and off on older boards unless you turned it on; adding a board never changes an existing board's setting. Both can start paid Pi runs, and both need the server to keep running.

The board header shows **Last 24 hours**: the cost of attempts and agent reviews that are running or finished in the last 24 hours.

## Automatic pickup

The server starts Ready cards for you, highest priority first, then oldest first. Priority is a whole number from -100 to 100 (default 0); `low`, `normal`, `high` and `urgent` are shorthands for -10, 0, 50 and 100. Set it when you create or edit a card, or from its details. Lanes list higher-priority cards first, and a card with a non-zero priority shows the number in its footer, warmer the higher it is.

- **Concurrency:** 1 to 4 runs at once (default 2). Manually started runs count toward it.
- **Agents at once, all boards:** card runs and agent reviews on every board share this many slots, since each ends with the repository's tests. Automatic (the default) is a quarter of the CPU cores, at least 2. Set it in **Settings > General** or with `topiary agents N|auto`. Automatic work (pickup, reviewer send-backs, CI, hook and conflict fixes, agent reviews) waits for a slot. A run you start yourself counts toward the limit but always starts. A free slot goes to a waiting agent review or automatic pull request before pickup starts another card. Pull request drafts written outside an agent review take a slot while Pi writes them, except a draft you ask for in the pull request dialog, which starts at once.
- **Limits:** the daily limit, the daily cost budget, the per-run cost limit and the agent reviewer's diff caps are spend limits. They apply only when the board's **Limits** switch is on, which is off by default, so a development board runs unthrottled. Turn it on in the board's settings or with `topiary limits on`; the stored values are kept while it's off. Concurrency, the loop guards (reviewer and hook send-backs, CI-fix runs, conflict repairs, automatic retries) and the board's run time limit always apply. A run takes the time and cost limits in force when it starts. All of them are decided in `server/repo-limits.ts`.
- **Daily limit** (when limits are on): 1 to 99 automatic starts in any rolling 24 hours (default 6), or 0 for no limit (`--limit off` in the CLI). At the limit, pickup waits and the board shows when the next slot opens. **Reset start limit** starts a new window and may start runs immediately.
- **Daily cost budget** (when limits are on): optional, off by default. When the board's last-24h cost reaches it, pickup waits and the board says why. Pickup resumes as older spend leaves the window, or when you raise or clear the budget. Running work isn't stopped, and manual starts still work. Cost comes from Pi's own pricing, so it's an estimate and can overshoot by whatever runs were already in progress.
- **Failed runs:** a card whose automatic run fails waits in Failed, and pickup carries on with the other Ready cards. Pickup never restarts a failed card, except for the automatic retry of a provider error.
- **Pauses:** pickup pauses on a startup error or an authentication or billing refusal from the provider (which would fail every card), and the board shows why. Turn it back on once you have dealt with it.
- Turning pickup off stops new starts. Runs already in progress keep going.

## Unattended review

A separate Pi agent reviews finished cards without you. It never merges into local `main`: on a local board an approved card waits for your **Approve**, and on a [GitHub pull request](github.md) board Topiary opens the PR and GitHub decides the merge.

```mermaid
flowchart LR
  A[Run reaches Review] --> C[Separate Pi reviewer<br/>runs the repo's checks itself]
  C -- request_changes --> S[Sent back to the implementer<br/>at most twice]
  C -- approve, local board --> H[Waits for your Approve]
  C -- approve, pull-request board --> P[Pushes and opens the PR]
  C -. needs a person or unclear verdict .-> H
```

- It's set per repository and is on for a board you add, with `topiary board-add` or in the UI. To turn it off, open the repository's edit (pencil) dialog and click **Turn off unattended review**; the same button turns it back on. Re-adding an archived board keeps the setting it had.
- Topiary only considers runs that reach Review after review was turned on: for a new board, after you added it.
- Failed reviews aren't retried.
- The reviewer reads the repository's `AGENTS.md`, `CLAUDE.md` and review instructions and runs the checks they ask for itself, instead of sending the card back for missing proof. Checks only a person can do, such as device runs, screenshots or staging access, leave the card for you.
- When it hands a card to you, or approves work a person should still try, the reviewer can list up to 8 checks only a person can do. They show as checkboxes under **Checks for you** on the card's Overview and Reviews tabs. Ticks are saved on that attempt, so a new attempt starts with a fresh list. A re-review of the same attempt, such as one after a restart, replaces the list and clears its ticks. A tick made on a list that has changed since you opened it, by another tick or a re-review, is refused and the card reloads the current list. `topiary show` prints them with `[x]` for ticked.
- Turning the setting off stops a review in progress from opening a PR.
- The reviewer is a full Pi agent in the card's worktree, with the same tools, extensions, skills, and context files as a card run. It can read code and run builds or tests, and runs locally with your permissions. It's told not to change anything; if the work changes during review, the card is left for you.
