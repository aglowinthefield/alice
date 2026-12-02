# Upgrading

Topiary runs from a Git checkout, so upgrading means moving that checkout forward on `main`, rebuilding the UI, and restarting the server. A service does this for you when you click **Update and restart**. Each release is a `v*` tag on `main`, and [CHANGELOG.md](../CHANGELOG.md) lists what each one changed.

## Before you upgrade

1. Read the changelog entries since your version for anything that needs you, such as a renamed setting or a higher minimum Pi version.
2. Back up the data directory's database and attachments, as below. Topiary updates the database schema when it starts and never changes it back, so an older version may not run on a database a newer one has opened.

### Stop every server

Only one server may use a data directory at a time, and its database files must not change while you copy, restore or rename them. Stopping a server ends its active runs, so stop it while none are running.

Stop every server that uses the data directory, and anything that would start one again: a service from `topiary service install`, a server running in a terminal, a Windows Task Scheduler task, or your own service manager. Then check that no process still holds the directory's lock or database. [Checking that no server owns the data directory](troubleshooting.md#checking-that-no-server-owns-the-data-directory) gives the commands for each.

### Back up

The data directory is the `TOPIARY_DATA_DIR` the server runs with, or `~/.local/share/topiary` when it isn't set. With every server stopped, copy these into one backup folder:

- `topiary.sqlite`, plus `topiary.sqlite-wal` and `topiary.sqlite-shm` if they exist. The `-wal` file can hold changes that aren't in `topiary.sqlite` yet, so the three files only make sense together.
- The `attachments/` folder, which holds the files the database lists.

Topiary also [backs up the database](server.md#server-data-and-restarts) before applying migrations. Those copies do not include attachments.

Then start the server again (`topiary service start` for a service) and upgrade. A service's **Update and restart** migrates the database when the new version starts, so take the backup before you click it.

## A service updates itself

`topiary service install` checks for updates every 2 minutes by running `scripts/update.sh`, which only fetches `origin/main`. `npm start` on its own has no file watcher and never checks.

When the fetch brings new commits, a notice in the bottom-left corner says how many and opens their subjects as a changelog. **Update and restart** runs `scripts/update.sh install`: it fast-forwards `main`, runs `npm install`, and builds the UI into `dist-next`.

The server then refuses new runs, chat messages, Approve, Publish and pull request drafts, pauses pickup, waits for agent reviews, chat replies and pull request work in progress to finish, and exits. Card runs keep going, and the restarted server picks them up. Until then it keeps serving the UI that matches its own API. The service manager restarts it, and the new server moves `dist-next` over `dist`.

When every pending change is UI-only (under `src/`, `public/` or `index.html`, outside the modules the server imports, plus tests and docs), the server installs it by itself within 30 seconds of the fetch, and the button reads **Update interface** if you get there first. It swaps the new build over `dist` without draining or restarting, keeps the old build's chunks so open pages still work, and open pages offer **Reload**. Updates that need a restart install by themselves the same way when nothing a restart waits for is going: no agent review, chat turn, pull request draft, hook check or push, and no run in Worktrunk hooks. Card runs in their shims don't hold them back. Otherwise they wait for you to ask, since the restart pauses new work until that work finishes.

To run Topiary under your own service manager instead, have it restart the server when it exits, as a systemd user unit with `Restart=always` does.

## Switching versions by hand

Use these steps to update a checkout without the service, to roll back, and to move an Alice install across.

1. [Stop every server](#stop-every-server), so none serves files you're about to replace.
2. Move the checkout: `git pull --ff-only origin main` to update, or `git checkout <tag or commit>` for an older version.
3. Run `npm install`.
4. If the server serves the built UI (a service, Windows, or `TOPIARY_SERVE_UI=1 npm start`), delete `dist-next` if it exists, then run `npx vite build`. A server moves a leftover `dist-next` over `dist` when it starts, which would bring back another version's UI, and `npm install` doesn't rebuild `dist`.
5. Start the server again: `topiary service start`, `npm start`, `npm run dev`, or your Task Scheduler task.

`npm run dev` serves the UI from the source and needs no build. While it runs, a `git pull` that changes the server's files makes its supervisor wait for agent reviews, chats and pull request work in progress and restart the server; card runs keep going through the restart. Stop `npm run dev` and start it again if `npm install` changed dependencies.

## Roll back

To go back to the version you backed up:

1. [Stop every server](#stop-every-server).
2. Move the current `topiary.sqlite`, `topiary.sqlite-wal`, `topiary.sqlite-shm` and `attachments/` out of the data directory into a folder of their own, so the newer data is kept. Leave no `-wal` or `-shm` file behind: SQLite would replay a newer `-wal` into the restored database.
3. Copy the backup's files and `attachments/` into the data directory.
4. Follow steps 2 to 5 of [Switching versions by hand](#switching-versions-by-hand), with `git checkout` and the version you backed up.

The restored database doesn't list attachments added after the backup, and the server deletes attachment files it doesn't know about when it starts. Step 2 keeps those files in the folder you moved them to. Cards, runs and settings changed after the backup are only in that moved database.

## After you upgrade

Run `topiary doctor`. A version that needs a newer Node or Pi fails the `node` or `pi` check: install Node 24.10 or newer, or run `pi update`. The server also refuses to start on an older Node. If you run Topiary as a service and moved Node, npm, Git, Pi, `wt`, or `gh`, reinstall the service to record the new paths. If it is running, wait for active runs to finish and run `topiary service stop --yes` first. Then run `topiary service install`. [Troubleshooting](troubleshooting.md) covers every failure.

The [desktop](desktop.md) and [iOS](../ios/README.md) clients don't update with the server. On a Mac, `scripts/install-desktop.sh` rebuilds the desktop app when it changed; rebuild the iOS app from Xcode.

## Upgrading from Alice

When migrating from Alice, replace the old names: `ALICE_*` settings, `~/.config/alice/alice.env`, `alice.sqlite`, `alice.service`, the `alice` command, `alice/<card>` branches, `/alice` PR comments, and the `dev.alice.*` app ids.

Alice's data directory is the `ALICE_DATA_DIR` it ran with, or `~/.local/share/alice` when that wasn't set. A service reads it from `~/.config/alice/alice.env`; a server started in a terminal reads it from that shell. The steps below call it the Alice data directory. If the service sets `XDG_CONFIG_HOME`, use that directory in place of `~/.config` for the env files below. To move an Alice install across:

1. With Alice still running, finish, merge or close every card that has started but isn't Done, and let active runs end. Topiary doesn't find their `alice/<card>` branches.
2. From the Alice checkout, before you update it, remove Alice's service and command, and stop every Alice server and anything that would start one again:
   - If Alice ran as a service, run `npm run alice -- service uninstall --yes`. It keeps the env file and the data directory.
   - If you linked the `alice` command, run `npm rm -g alice` now. Once the checkout is updated, npm no longer knows that command and leaves it behind.
   - Stop servers in terminals and Task Scheduler tasks as [Checking that no server owns the data directory](troubleshooting.md#checking-that-no-server-owns-the-data-directory) describes.
3. Check that no process holds `server.lock` or `alice.sqlite` in the Alice data directory, with the same commands, putting `alice.sqlite` in place of `topiary.sqlite`.
4. With the servers stopped, copy `alice.sqlite`, `alice.sqlite-wal` and `alice.sqlite-shm` (if present), `attachments/`, and `~/.config/alice/alice.env` (if present) into a new private backup directory. Verify the copies before renaming anything.
5. Stop here if **any** destination exists: `topiary.sqlite`, `topiary.sqlite-wal`, or `topiary.sqlite-shm` in the Alice data directory, or `~/.config/topiary/topiary.env`. Do not overwrite an existing install or pair its sidecars with the Alice database.
6. In the Alice data directory, rename `alice.sqlite` to `topiary.sqlite`. If `alice.sqlite-wal` or `alice.sqlite-shm` exist, rename them to `topiary.sqlite-wal` and `topiary.sqlite-shm` in the same step, since the `-wal` file can hold changes that aren't in `alice.sqlite` yet. Keep the directory where it is, because runs record their worktree paths inside it.
7. Carry the settings across, with `TOPIARY_DATA_DIR` set to the Alice data directory:
   - If `~/.config/alice/alice.env` exists, move it to `~/.config/topiary/topiary.env`, rename each `ALICE_` variable in it to `TOPIARY_`, and add `TOPIARY_DATA_DIR` if it isn't there.
   - If you start the server from a terminal, set the same `TOPIARY_*` variables in your shell profile instead.
   - Set `TOPIARY_DATA_DIR` in the shell you run `topiary` from too, since the CLI reads only its own environment and `topiary doctor` checks that directory.
8. Update the checkout and put the `topiary` command on your `PATH`:

   ```sh
   git pull --ff-only origin main
   npm install
   npm link
   ```

9. Build the UI if your server serves it: delete `dist-next` if it exists, then run `npx vite build`. The `dist` left from Alice is an Alice build, and `topiary service install` builds only when `dist` is missing.
10. Start Topiary: `topiary service install` on Linux and macOS for a service, or the way you started Alice. Then run `topiary doctor`.

Browser settings such as the theme start fresh, and the desktop and iOS apps install as new apps, so enter the server address in them again.
