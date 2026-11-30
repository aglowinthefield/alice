# Topiary and Hermes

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
