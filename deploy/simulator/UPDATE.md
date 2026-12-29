# Update a standalone simulator

Keep `update.sh` beside `docker-compose.yml` on the **local Docker host**.
Start the simulator normally before the first update. Use a recent Docker
Compose plugin (`config --hash`, `up --wait --wait-timeout`) and an account
that can read and restore the simulator files with their original ownership.

```sh
./update.sh           # or ./update.sh update
./update.sh rollback  # undo the last upgrade once, without pulling
```

Compose resolves `SIM_IMAGE` (default `ghcr.io/privatecay/marine-equipment-simulator:latest`)
and `SIM_DATA` (default `./data`) from the environment and `.env`. The script
never sources or edits `.env`. It requires the configured `/data` bind to
match the deployed one. Use a dedicated directory with a regular `devices.json`.
Don't move it, change Compose settings, or run other deployments during an update.

The updater includes `docker-compose.override.yml` when present, so an
opted-in NAS keeps the same RAW port mapping. Check `docker compose config`
first if you have custom overrides. It updates only `nmea-simulator`; after
a successful upgrade run `docker compose up -d --no-deps --pull never lab-bonjour`
if you installed the Bonjour override. This refreshes the advertiser using
the already-pulled image. The updater leaves `data/lab-id.txt` in place;
include it in full backups to preserve the installation's identity.

The updater tags the running image locally and pulls before stopping anything.
An unchanged image skips the restart. Otherwise it stops only `nmea-simulator`,
backs up `devices.json` and optional `admin-password.txt`, then waits up to
120 seconds for container health. Startup or health failure triggers rollback
and returns a nonzero exit code even if recovery succeeds.

Rollback saves the newer `devices.json` under `before-rollback.*`, restores
the earlier file and image, and leaves the current password and other files alone.
It does **not** pin future deployments: set `SIM_IMAGE` to a known-good release
before a subsequent `docker compose up` if you want to stay on that release.

**Keep `.simulator-updates/` private and out of Git.** It can contain plaintext
passwords. Backups and `marine-equipment-simulator-rollback:*` image tags are retained
until you remove them. Do not prune the last recovery pair. After an interruption,
check the service and `.simulator-updates/previous` before retrying rollback;
remove a stale `lock` directory only after confirming no updater is running.
