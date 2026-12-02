# Troubleshooting

Each `WARN` and `FAIL` row from `topiary doctor` links to its section on this page, and each heading is the check's name as doctor prints it.

Run doctor with `topiary doctor`, or `npm run topiary -- doctor` from the checkout. It exits 1 when any check fails. While there are no boards, the setup screen in the browser runs the same tool checks.

A tool check's row ends with `fix:` and the short fix. This page covers what to try when that isn't enough.

On a terminal, the link prints on its own line under the row:

```
FAIL  pi        pi 0.99.2 is too old; Topiary needs Pi 1.0.4 or newer; fix: Run `pi update`, or see https://docs.pi.dev/latest/quickstart
                help: https://github.com/aglowinthefield/topiary/blob/main/docs/troubleshooting.md#pi
```

Piped into another command, each check stays one tab-separated line, and the link ends the detail after `; help: `.

Issues are public. Doctor prints `set (hidden)` for variables whose names suggest a secret, but it still prints paths, your Git name and email, hostnames and tool errors. Before you paste its output into a bug report, review it and remove anything you don't want public.

Against a remote `TOPIARY_URL`, doctor checks only the server and its boards, because the tools and paths belong to the server's machine. To check those, run doctor on that machine.

## `topiary server`

`WARN version unavailable` appears only against a remote server, when doctor couldn't read the server's version from `/api/status`.

- If the `server` row failed too, the server didn't answer at all. Fix that first; see [`server`](#server).
- If the `server` row passed, the server listed its boards but didn't answer `/api/status`. An older server without that route gives this warning. To fix it, update the server; see [Upgrading](upgrading.md).

## `server`

The CLI couldn't list the server's boards. The detail says which of two things went wrong.

**`Cannot reach Topiary at <address>`:** nothing answered at that address.

- If no server is running, start one: `topiary service install` keeps it running in the background, `npm start` runs it in the foreground, and `npm run dev` runs it with reloads. They share port 4317 and the data directory, so run only one. On Windows, follow [Windows](server.md#windows).
- The CLI uses `http://127.0.0.1:4317` unless `TOPIARY_URL` or `TOPIARY_PORT` says otherwise. Check that they match the server's address and port.
- For a server on another machine, check that it's up, that `TOPIARY_URL` names it, and that `TOPIARY_ALLOW_REMOTE=1` is set. The server must list the hostname you use in its `TOPIARY_ALLOWED_HOSTS`. See [Hosting on another machine](server.md#hosting-on-another-machine).

**`Topiary <status>: <error>`:** a server answered with an HTTP error.

- `Topiary 403: Local access only` means the server doesn't accept the hostname in `TOPIARY_URL`. Add that hostname to the server's `TOPIARY_ALLOWED_HOSTS` and restart it, or use an address it already accepts.
- Any other status comes with the server's own error. The server's log (**Logs** in the sidebar, or `logs/topiary.log` in its data directory) has the details.

## `node`

Topiary needs Node 24.10 or newer. Install it, then run `npm install` and `topiary doctor` again. If you run Topiary as a service, reload its recorded paths as described under [service](#service).

## `git`

- **`git not found on PATH`:** the CLI couldn't run `git --version`. Install Git and make sure `git` is on the `PATH` of the shell or service that runs Topiary. A service records where git is, so [reload the service paths](#service) after moving it.
- **Any other detail** is the first line of the error `git --version` printed. Run `git --version` yourself to see all of it.

## `git identity`

Git has no committer name or email. Approve commits the card's work as you, so Git needs both:

```sh
git config --global user.name "Your Name"
git config --global user.email you@example.com
```

## `pi`

Topiary starts agent runs with `pi`, version 1.0.4 or newer.

- **Not found:** install Pi by following its [quickstart](https://docs.pi.dev/latest/quickstart). If `pi` lives somewhere off the `PATH`, set `TOPIARY_PI_BIN` to its full path.
- **Too old:** run `pi update`, then `pi --version` to confirm.
- **`--version failed`:** run `pi --version` yourself to see the error.
- **`printed no version`** (a warning): your build of Pi doesn't print a version number, for example a development build. Make sure it's at least 1.0.4.

## `pi models`

Doctor found no models it can use, so every run would fail. It reads the same list the server uses for the model field in settings.

- **`--list-models failed:`** Pi itself returned an error, and the detail shows its first line. Run `pi --list-models` and read the whole error before you change providers. A broken Pi install, settings file or extension gives this too.
- **`pi lists no models`:** Pi ran but has no provider set up. Set one up by following [Pi's provider docs](https://docs.pi.dev/latest/providers), then check that `pi --list-models` lists at least one model.

## `worktrunk`

This check only warns, because [Worktrunk](https://worktrunk.dev) is optional. Without it, your repository's worktree hooks (such as installing dependencies in a new card worktree) don't run.

To use them, install Worktrunk, or point `TOPIARY_WT_BIN` at its `wt` binary. To silence the warning without installing it, set `TOPIARY_WT_BIN=` (empty), which turns hooks off. See [Worktrunk hooks](reference.md#worktrunk-hooks).

## `gh`

The [GitHub CLI](https://cli.github.com) is missing, or `gh auth status` failed. Only [GitHub pull request](github.md) boards need it: the check fails when one exists and names those boards, and only warns otherwise.

To fix it, install `gh` and run `gh auth login`. To use a different binary, set `TOPIARY_GH_BIN`. Until `gh` works, a pull request board shows the error and Topiary does nothing on it.

## `data dir`

Topiary can't write to its data directory, which holds the database, worktrees, attachments and logs. The default is `~/.local/share/topiary`; `TOPIARY_DATA_DIR` changes it.

Fix the directory's permissions, or set `TOPIARY_DATA_DIR` to a directory the server's account can write. Doctor checks the nearest existing parent when the directory doesn't exist yet, since the server creates it.

## `server lock`

`server.lock` in the data directory has no PID in it. One server owns a data directory at a time: it writes its PID to the lock when it starts and removes the lock when it stops. A lock with no PID is either a server in the middle of starting or one that crashed while starting.

Delete `server.lock` only after [checking that no server owns the data directory](#checking-that-no-server-owns-the-data-directory), then start the server again.

A lock whose PID is no longer running passes, because the next server takes it over by itself.

## `service`

The installed service runs an `npm` that no longer exists, usually after Node moved or was upgraded through a version manager. Wait for active runs to finish, then run `topiary service stop --yes` followed by `topiary service install`. On macOS, install rewrites the plist but does not replace a loaded server agent. Stopping first makes launchd load the new paths. See [Running as a service](server.md#running-as-a-service).

## `board`

Each board gets a row named `board` and its repository path (`board <host>:<path>` for a remote server).

- **`repository path does not exist`:** the repository moved or was deleted. Edit the board's path with the pencil button next to it. Its cards move only if none has run yet.
- **`not a Git repository with a commit`:** card worktrees start from `HEAD`, so the repository needs at least one commit. Commit something, or run `git commit --allow-empty -m "Initial commit"`.
- **`integration:` (failure):** the last GitHub sync failed on a pull request board. The board shows the error, and automatic pickup waits until a sync succeeds. Common causes:
  - `gh` is missing or signed out (see [`gh`](#gh)).
  - `origin` isn't the board's GitHub repository, or its default branch isn't `main`.
  - Local `main` can't fast-forward to `origin/main` (see [Keeping local main current](github.md#keeping-local-main-current)).
- **`integration:` (warning):** fetching `origin` failed and Topiary is retrying. It turns into a failure if fetches keep failing.
- **`pickup paused:`** automatic pickup stopped on this board, for example after a start failed or the provider refused authentication or billing. Fix the cause, then turn pickup back on in the board's settings or with `topiary pickup on --yes`. See [Automatic pickup](automation.md#automatic-pickup).

## Checking that no server owns the data directory

One server owns a data directory at a time. Before you delete `server.lock`, or copy, restore or rename the database files, stop every server that uses the directory and anything that would start one again. Then check that no process still holds the directory's files.

The data directory is the `TOPIARY_DATA_DIR` the server runs with, or `~/.local/share/topiary` when it isn't set.

1. Stop each server, and whatever restarts it:
   - **A service** from `topiary service install` (Linux and macOS): run `topiary service stop --yes`. It stays stopped until you run `topiary service start` or log in again.
   - **A server in a terminal** (`npm start` or `npm run dev`): press Ctrl-C. `npm run dev` restarts a server that crashes, so stop the whole command.
   - **A Windows Task Scheduler task:** end it and disable it until you're done, with `schtasks /End /TN "<task name>"` and `schtasks /Change /TN "<task name>" /DISABLE`. Enable it again afterwards with `/ENABLE`.
   - **Your own service manager**, such as a systemd unit with `Restart=always`: stop the unit through that manager, so it doesn't start the server again.
2. Check that no process holds the directory's lock or database. A running server keeps both open, from the moment it takes the lock.
   - **macOS and Linux:** `lsof "<data dir>/server.lock" "<data dir>/topiary.sqlite"` prints nothing.
   - **Windows:** open Resource Monitor (`resmon`), and on the **CPU** tab search **Associated Handles** for the data directory's path. No process should hold `server.lock` or `topiary.sqlite`.
