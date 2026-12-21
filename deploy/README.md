# Run Marine Instrument Lab in Docker

## Standalone installation

Use Docker Engine with a recent Compose plugin (`docker compose up --wait`)
on Linux AMD64 or ARM64. Only the host needs Docker. No Git checkout, Node,
or Device Library download is needed. These downloads require the first
[stable release](https://github.com/privatecay/marine-instrument-lab/releases/latest).
Until then, use the [source build](#build-from-source).

```sh
mkdir marine-instrument-lab && cd marine-instrument-lab
base=https://github.com/privatecay/marine-instrument-lab/releases/latest/download
curl -fLO "$base/docker-compose.yml"
curl -fLO "$base/update.sh"
curl -fLO "$base/UPDATE.md"
chmod +x update.sh
mkdir -m 700 data
docker network inspect nmea-lab >/dev/null 2>&1 || docker network create nmea-lab
```

The container defaults to UID/GID `1000:1000`. On Linux, use a non-root
account that owns `data` and can run Docker. If its IDs differ, set
`SIM_USER` in `.env`, e.g. `echo "SIM_USER=$(id -u):$(id -g)" >> .env`.
Keep the same owner on upgrades. Run `docker compose up -d --pull always --wait`.

Open http://127.0.0.1:8080. By default there is no password. To enable HTTP
Basic authentication, put a password of at least 12 characters in
`data/admin-password.txt` and restart the simulator. The username is `admin`.
On another machine, forward the loopback port with
`ssh -L 8080:127.0.0.1:8080 user@host`. Keep this network isolated from physical gateways. Never
publish the unauthenticated RAW stream or the manager to the internet.

## Updates

**Catalog:** After GitHub Pages publishes the Device Library feed, the lab
refreshes at startup, every six hours, or from **Device library → Refresh
library**. The last good snapshot, including artwork, lives in
`/data/lab-catalog.json`. This is a replaceable cache, separate from your boats.
For offline-only installations, set `SIM_CATALOG_SYNC=off` in `.env` with
the shipped Compose file, or add `SIM_CATALOG_SYNC: "off"` under the
simulator service's `environment` in a custom Compose project. Recreate
the container for environment changes to take effect.

**Simulator and engine:**
Run updates **on the Docker host**, in the installation directory. The
default `:latest` tracks stable releases. To freeze a version, set
`SIM_IMAGE=ghcr.io/privatecay/marine-instrument-lab:X.Y.Z` in `.env` using
a published version without `v`. Change it before upgrading a pinned install.
Use `:edge` only to opt into development builds. Publishing an image never
restarts your container.

Review the [updater instructions](simulator/UPDATE.md) before running the
updater. On a running installation:

```sh
sh update.sh
```

This pulls before stopping, backs up the simulator files in
`.simulator-updates/`, then checks health and rolls back a failed upgrade.
Use `sh update.sh rollback` to restore the previous image and saved boats
after a successful upgrade. The current password is left intact.

If managing backups yourself, back up `data/` and record the running
version before `docker compose up -d --pull always --wait`. This shorter
command does not back up or roll back automatically. A restart alone won't
pull a new image. Never start an older image against incompatible saved boats;
restore the matching backup. Keep passwords and backups private.

To migrate from the old local build, reuse the original Compose directory,
project name, network and `SIM_DATA` path. Back up the data and old Compose
file first, then replace the Compose file and remove any local `SIM_IMAGE`
override. A different project directory can start a second, empty simulator.

## Build from source

From the repository root:

```sh
docker build -f deploy/simulator/Dockerfile -t marine-instrument-lab:local .
docker network inspect nmea-lab >/dev/null 2>&1 || docker network create nmea-lab
mkdir -p deploy/simulator/data
SIM_IMAGE=marine-instrument-lab:local docker compose -f deploy/simulator/docker-compose.yml up -d --wait
```

For repeated local use put `SIM_IMAGE=marine-instrument-lab:local` in
`deploy/simulator/.env` and run Compose from `deploy/simulator`. Rebuild the
image manually instead of pulling it.

## Optional Signal K

From the repository root start the independent Signal K project using
`docker compose -f deploy/signalk/docker-compose.yml up -d`. Complete setup
at http://127.0.0.1:3000. Add a Yacht Devices RAW TCP (NMEA 2000) connection
to host `nmea-simulator` port `2223` on the shared `nmea-lab` Docker network.
Disable other demo feeds. For an automated check with disposable containers
and temporary data use `node scripts/smoke-simulator.mjs marine-instrument-lab:local`.

`SIM_DATA`, `SIGNALK_DATA`
and `LAB_NETWORK` override storage paths and network name. Keep local
overrides and data outside version control. Back up both data directories
before upgrades. Older versions cannot read multi-boat files.
