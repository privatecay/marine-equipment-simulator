# Run Marine Equipment Simulator in Docker

## Standalone installation

Use Docker Engine with a recent Compose plugin (`docker compose up --wait`)
on Linux AMD64 or ARM64. Only the host needs Docker. No Git checkout, Node,
or Marine Equipment Library download is needed. The installer and `:latest` image track the
[stable release](https://github.com/privatecay/marine-equipment-simulator/releases/latest).

```sh
mkdir marine-equipment-simulator && cd marine-equipment-simulator
base=https://github.com/privatecay/marine-equipment-simulator/releases/latest/download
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

## Bonjour on a Linux NAS

The base Compose file doesn't publish RAW to the host or advertise it.
For opt-in discovery use Linux Docker Engine with host networking available,
a reserved NAS IPv4 address and a dedicated trusted lab LAN. Use version
0.1.5 or newer with its matching `docker-compose.bonjour.yml`, `update.sh`
and image. Alternatively, [build locally](#build-from-source), put
`SIM_IMAGE=marine-equipment-simulator:local` in `deploy/simulator/.env`, and run
the commands below from `deploy/simulator` **skipping the download**.

In the standalone installation directory, download the extra release asset:

```sh
base=https://github.com/privatecay/marine-equipment-simulator/releases/latest/download
curl -fLO "$base/docker-compose.bonjour.yml"
```

Replace `192.168.1.42` with the NAS's **primary lab interface address**,
never `0.0.0.0`, a container IP or a public address. Leave `SIM_HTTP_BIND`
at `127.0.0.1:8080`. Add these settings once; `SIM_BONJOUR_NAME` is optional
and defaults to `Marine Equipment Simulator`. If you have a custom override,
merge it manually instead of overwriting it.

```sh
echo 'SIM_RAW_HOST=192.168.1.42' >> .env
echo 'SIM_BONJOUR_NAME=Workshop Simulator' >> .env
cp -i docker-compose.bonjour.yml docker-compose.override.yml
docker compose config
docker compose up -d --wait
docker compose logs lab-bonjour
```

Use plain `docker compose` in this directory; `-f docker-compose.yml` alone
ignores the override. Only TCP `2223` is added on the selected address.
Signal K still uses `nmea-simulator:2223` on `nmea-lab`. Only `lab-bonjour`
uses host networking. It polls the local simulator's `/health` every five
seconds and withdraws the advertisement during downtime. It mounts no files.
The simulator keeps its UUID in `/data/lab-id.txt`; preserve it for upgrades
but exclude it when cloning a lab. No host Avahi install is required.

Allow multicast DNS (UDP `5353`) and TCP `2223` on the lab LAN. Join that
Wi-Fi on the iPhone, grant Conn Local Network access and select the named
simulated lab. To check discovery from a Mac, run
`dns-sd -B _ydwg-raw._tcp local.` then
`dns-sd -L "Workshop Simulator" _ydwg-raw._tcp local.`. Expect a
`equip-sim-….local.` target, port `2223`, `v=1`, `source=simulated` and
`id=<UUID>`. If multicast is filtered, enter the NAS LAN IP and port `2223`
manually. Guest Wi-Fi client isolation can block both methods.

This persists across restarts. RAW is unauthenticated and supports simulated
switch commands. Never route or forward it to the internet, a physical
gateway or live Signal K. Keep a separate lab network and Conn configuration;
disconnect the lab and confirm the live source before using real instruments.
To disable the stock override, run the following **before** removing the two
settings from `.env` (keep `data/`):

```sh
docker compose down
mv docker-compose.override.yml docker-compose.override.yml.disabled
docker compose up -d --wait
```

## CZone switching

To accept CZone 65280 on/off commands (0.1.6 or newer), add `SIM_CZONE=proprietary`
or `SIM_CZONE=standard` to `.env` and recreate the container with
`docker compose up -d --wait`. For your own circuits, put a JSON file in the
data directory and add `SIM_CZONE_CONFIG=/data/czone.json`. See
[CZone switching](../README.md#czone-switching-experimental). Keep the lab
off any network bridged to a real CAN bus.

## Updates

**Catalog:** After GitHub Pages publishes the Marine Equipment Library feed, the lab
refreshes at startup, every six hours, or from **Library → Refresh
library**. The last good snapshot, including artwork, lives in
`/data/lab-catalog.json`. This is a replaceable cache, separate from your boats.
For offline-only installations, set `SIM_CATALOG_SYNC=off` in `.env` with
the shipped Compose file, or add `SIM_CATALOG_SYNC: "off"` under the
simulator service's `environment` in a custom Compose project. Recreate
the container for environment changes to take effect.

**Simulator and engine:**
Run updates **on the Docker host**, in the installation directory. The
default `:latest` tracks stable releases. To freeze a version, set
`SIM_IMAGE=ghcr.io/privatecay/marine-equipment-simulator:X.Y.Z` in `.env` using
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
docker build -f deploy/simulator/Dockerfile -t marine-equipment-simulator:local .
docker network inspect nmea-lab >/dev/null 2>&1 || docker network create nmea-lab
mkdir -p deploy/simulator/data
SIM_IMAGE=marine-equipment-simulator:local docker compose -f deploy/simulator/docker-compose.yml up -d --wait
```

For repeated local use put `SIM_IMAGE=marine-equipment-simulator:local` in
`deploy/simulator/.env` and run Compose from `deploy/simulator`. Rebuild the
image manually instead of pulling it.

## Optional Signal K

From the repository root start the independent Signal K project using
`docker compose -f deploy/signalk/docker-compose.yml up -d`. Complete setup
at http://127.0.0.1:3000. Add a Yacht Devices RAW TCP (NMEA 2000) connection
to host `nmea-simulator` port `2223` on the shared `nmea-lab` Docker network.
Disable other demo feeds. For an automated check with disposable containers
and temporary data use `node scripts/smoke-simulator.mjs marine-equipment-simulator:local`.

`SIM_DATA`, `SIGNALK_DATA`
and `LAB_NETWORK` override storage paths and network name. Keep local
overrides and data outside version control. Back up both data directories
before upgrades. Older versions cannot read multi-boat files.
