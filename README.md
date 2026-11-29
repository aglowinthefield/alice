# Topiary

<img src="docs/images/topiary.png" alt="Topiary" width="96" align="right" />

A local kanban board that hands coding tasks to [Pi](https://pi.dev) agents, one Git worktree per card, and merges nothing into your `main` branch until you approve it. It runs on `127.0.0.1` with one SQLite file and no account. Pi runs with your files and credentials, so read the [trust model](docs/security.md) first.

## Install

You need Node 24, Git, and [Pi](https://docs.pi.dev/latest/quickstart) 1.0.4 or newer as `pi` on your `PATH`, with a [model provider set up](https://docs.pi.dev/latest/providers).

```sh
git clone https://github.com/aglowinthefield/topiary.git && cd topiary
npm install
npm link       # puts the topiary command on your PATH
```

Then start one server. Both of these use port 4317 and the same data directory:

- `npm run dev` serves the board on http://127.0.0.1:5173 and reloads when the code changes.
- `topiary service install` runs it in the background on http://127.0.0.1:4317 and updates it.
- On Windows, neither works yet: follow [Windows](docs/server.md#windows).

## Your first card

1. **Check your setup** with `topiary doctor`, then **add a repository** by entering its Git root.
2. **Create a card** describing the task, or run `topiary add fix the flaky login test` in that repository.
3. **Start it.** A run uses paid model tokens.
4. **Review the diff** when Pi finishes, then **Approve and merge into local main** or **Request changes**.

Docs: [Reference](docs/reference.md) · [CLI](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) · [Upgrading](docs/upgrading.md) · [Trust model](docs/security.md) · [Contributing](CONTRIBUTING.md)

## A tour

These screenshots come from a demo board with real runs. Pi finished one card and you merged it. Another waits in Review, and two cards wait on it.

**Board.** Each repository gets a board with lanes from Triage to Done. Two Ready cards wait on the card in Review, which is your turn.

![The Topiary board: cards in Triage, Ready and Review lanes](docs/images/board.png)

**Review.** The diff shows what the agent changed against `main`. Comment on lines, send the card back with **Request changes**, or approve.

![The Review tab: approve, request changes, and a unified diff of src/fetch.js](docs/images/review-diff.png)

**Attempts.** Each run keeps its worktree path, a transcript grouped by turn, and its token cost. A retry continues the same Pi session.

![The Attempts tab: one attempt with its transcript and cost](docs/images/card-attempt.png)

**Visualizer.** Dependencies drawn as a graph. Dashed cards are blocked until the card they depend on is Done.

![The Visualizer: one card in Review with two blocked cards depending on it](docs/images/visualizer.png)

## Why Topiary

- **A workspace per card.** Every card starts in its own worktree and branch (`topiary/CARD_ID`), so parallel runs don't share files. That's a starting point, not a boundary: Pi runs with the server account's files and credentials and can edit your main checkout too. The [trust model](docs/security.md) says what a run can reach.
- **You approve.** A finished run only reaches **Review**. New boards start with unattended review on: an agent reviewer checks each finished card, and on a GitHub pull-request board its approval pushes the branch and opens a PR. Turn it off per board in its settings. Topiary also pushes CI fixes and conflict repairs to an open PR by itself; the [push table](docs/security.md#what-topiary-pushes) lists every case.
- **Parallel.** Several cards can run at once, and cards can wait on other cards.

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

## Problems it solves

- **Agents step on your work.** Running an agent in your checkout mixes its edits with yours. Topiary gives each task a separate worktree.
- **Parallel tasks collide.** Cards run side by side without sharing files, and dependencies make a card wait until the cards it needs are Done.
- **Changes land unreviewed.** Review shows the diff, lets you comment on lines and send the card back, and only your approval merges it.
- **Work gets lost between sessions.** Cards, attempts, transcripts, costs and review history stay on the board, and a retry continues the same Pi session.
- **Spend is invisible.** Each attempt shows its tokens and cost, the board shows the last 24 hours, and an optional daily budget stops automatic pickup.
- **Babysitting.** Opt-in automatic pickup starts Ready cards for you, and unattended review (on for new boards) checks finished cards, sends fixable problems back, and opens the PR on pull-request boards without you.

## Topiary and Hermes

[Hermes](https://github.com/NousResearch/hermes-agent) is a general-purpose agent, and it ships its own [Kanban board](https://hermes-agent.nousresearch.com/docs/user-guide/features/kanban) for routing tasks between agent profiles. Topiary is narrower: a board for coding work, built around Git and review of the diff.

| | Topiary | Hermes Kanban |
| --- | --- | --- |
| Board, cards and dependencies | ✅ | ✅ |
| Local SQLite, no account | ✅ | ✅ |
| Review lane before Done | ✅ | ✅ |
| Retries and attempt history | ✅ | ✅ |
| Git worktree per card | ✅ Always, branch `topiary/CARD_ID` | ⚠️ Opt-in; the default workspace is a scratch directory |
| Review the code diff in the UI | ✅ | ❌ |
| Line comments on the diff, sent back as feedback | ✅ | ❌ |
| One-click merge into local `main` | ✅ | ❌ |
| Open a PR on approval | ✅ | ✅ |
| Unattended reviewer agent | ✅ On for new boards, runs the repository's checks itself | ✅ Automatic `sdlc-review` reviewer |
| Per-attempt tokens and cost | ✅ | ❌ |
| 24-hour spend and a daily budget that stops pickup | ✅ | ❌ |
| Dependency graph visualizer | ✅ | ❌ |
| `doctor` command to check your setup | ✅ | ✅ |
| Multiple agent profiles and roles | ❌ Pi only | ✅ |
| Automatic task decomposition | ❌ | ✅ |
| Several boards | ✅ One per repository | ✅ |

✅ means supported, ⚠️ means partly, ❌ means not supported. For Hermes, ❌ means I didn't find it in its Kanban docs, which change quickly, so check them before relying on a row.

Pick Topiary when you want coding tasks isolated per Git worktree, reviewed as diffs, and approved before anything lands. Pick Hermes Kanban when you need a fleet of differently configured agents.

## Platforms

| Part | Runs on | Status |
| --- | --- | --- |
| Server, web board and CLI | macOS, Linux, Windows | Supported. Windows has no `topiary service` command yet; see [Windows](docs/server.md#windows). |
| [Desktop client](docs/desktop.md) | macOS, Linux, Windows | Preview. Build it yourself; v1 has no signed installers, notarization or automatic updates. |
| [iOS client](ios/README.md) | iOS | Preview. Build it from Xcode. Release signing and App Store distribution are out of scope for v1. |

Both clients connect to a Topiary server you already run. The Tauri desktop client has no Electron or bundled backend: run `npm run desktop:dev` after installing the Tauri platform prerequisites, and see the desktop guide for server access, builds, tests and platform limits.

## What's next

- Read-only Linear import into local cards, keyed by issue ID. Topiary won't write to Linear.
- Better process identity checks for interrupted runs, beyond PID liveness.
- External CI before approval and automatic card creation.

## License

Topiary is under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2). You can use, change and share it for any purpose except offering a product or service that competes with Topiary. Two years after each release, that release's code also becomes available under the Apache License 2.0.
