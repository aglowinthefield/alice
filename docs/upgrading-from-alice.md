# Upgrading from Alice

Topiary 0.2.0 reads none of the names it had as Alice or, before that, Bakery. To upgrade such an install, point Topiary at its existing data directory, rename the database and the card branches, and rebuild the UI.

Don't move the data directory. The database and Git both record each card worktree by its absolute path inside it, so a moved directory leaves cards pointing at worktrees that are gone.

`~` below is your home directory, `%USERPROFILE%` on Windows. Run `alice` commands from the old checkout before you update it.

## 1. Settle pull requests

On a GitHub pull-request board, Topiary 0.2.0 finds a card's PR only from its `topiary/<card>` branch. While the old server still runs, go through the open PRs from `alice/<card>` and `bakery/<card>` branches:

- Merge the ones that are ready on GitHub. At its next sync, the old server moves a merged PR's card from Review to Done.
- Leave the rest open. After the upgrade, either link each one to its card with `topiary pr CARD_ID URL`, or let the card's next Approve open a new PR from `topiary/<card>` and close the old one yourself. Topiary follows a linked PR's checks and merge, but never pushes to it, so make further changes on its branch by hand.

Don't delete any of these branches. They hold the cards' unmerged work.

## 2. Find the data directory

The data directory is the first of these that the old server used:

1. `ALICE_DATA_DIR`, then `BAKERY_DATA_DIR`, as set in the old env file (`~/.config/alice/alice.env` or `~/.config/bakery/bakery.env`) or in the environment that starts the server.
2. `~/.local/share/bakery`, which Alice kept using when it existed.
3. `~/.local/share/alice`.

Older and newer versions applied these rules differently, so confirm the directory while the old server runs: its `server.lock` file holds the running server's PID. The database is `alice.sqlite` in that directory, or `bakery.sqlite` when there is no `alice.sqlite`.

## 3. Stop the old server and back up

1. Stop the server so nothing writes to the database:
   - For a service, run `alice service uninstall --yes`. It removes the `alice.service` or `bakery.service` units, or the `dev.alice.*` or `dev.bakery.*` launch agents on macOS, and keeps the env file and the data directory.
   - If the checkout has already updated and has no `alice` command, run `systemctl --user disable --now alice.service alice-update.timer` (or the `bakery` names), or remove the launch agents.
   - Stop a server you run by hand, or from Task Scheduler on Windows, the way you started it.
2. Check that no process holds the data directory's `server.lock`.
3. Copy the whole data directory somewhere safe, for example `cp -a ~/.local/share/alice ~/alice-backup`. On Windows, copy the folder in Explorer or with `robocopy <data dir> <backup> /E`.

## 4. Rename the database in place

In the data directory:

1. If a `topiary.sqlite` is already there, rename it to `topiary.sqlite.unused` so nothing overwrites it.
2. Rename `alice.sqlite` (or `bakery.sqlite`) to `topiary.sqlite`.
3. Rename its `-wal` and `-shm` files the same way if they exist, for example `alice.sqlite-wal` to `topiary.sqlite-wal`.

If a Topiary start already made a new `~/.local/share/topiary`, leave it alone. Topiary stops using it once `TOPIARY_DATA_DIR` names the old directory.

## 5. Rename the card branches

In each board's repository, list the old card branches with `git branch --list "alice/*" "bakery/*"`. Rename each one to its Topiary name, for example `git branch -m alice/<card> topiary/<card>`.

This covers every card with unmerged work: running, in Review, Failed and closed, so Reopen still finds a closed card's work. Git moves a card's worktree onto the renamed branch with it. If a `topiary/<card>` branch already exists, Git refuses the rename; compare the two branches before you choose one. Branches on `origin` keep their names.

## 6. Move your settings

Copy the old env file to `~/.config/topiary/topiary.env`. In it, rename each `ALICE_` or `BAKERY_` prefix to `TOPIARY_`, and set `TOPIARY_DATA_DIR` to the data directory from step 2, in place of any old `*_DATA_DIR` line. Keep `TOPIARY_SERVE_UI=1`.

The service reads this file, but the CLI doesn't. Set `TOPIARY_DATA_DIR` in your shell too, so `topiary doctor`, `topiary backup` and `topiary restore-backup` use the same directory.

On Windows, which has no env file, set the same variables as user environment variables, for example `setx TOPIARY_DATA_DIR "%USERPROFILE%\.local\share\alice"`. They apply to processes started afterwards.

## 7. Update, build and start

In the checkout, run:

```sh
git pull --ff-only origin main
npm install
npx vite build --outDir dist-next --emptyOutDir
```

The server moves `dist-next` over `dist` when it starts, so it serves Topiary's UI instead of Alice's. Building into `dist-next` also replaces a leftover Alice build there, which would otherwise take the new one's place. `topiary service install` alone builds only when `dist/` is missing, so it would keep serving Alice's UI.

Then start Topiary:

- As a service on Linux or macOS: `npm run topiary -- service install`.
- By hand: `env TOPIARY_SERVE_UI=1 TOPIARY_DATA_DIR=<data dir> npm start`.
- On Windows: start `npm start` from Task Scheduler at logon, as [Running as a service](reference.md#running-as-a-service) describes, after setting the variables from step 6.

On its first start, Topiary copies the database to `<data dir>/backups/` and migrates it to the 0.2.0 schema.

## 8. Check

Run `npm run topiary -- doctor`. Its `data dir` row names the directory from step 2. Open the board and check that your cards are there. If the board is empty, Topiary opened another database: stop it, then check `TOPIARY_DATA_DIR` and the database's file name.
