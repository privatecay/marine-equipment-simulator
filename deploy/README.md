# Run Marine Instrument Lab in Docker

Run these commands from the repository root. The container runs as the
unprivileged `node` user. The simulator data directory must be writable by
that user (UID 1000 on Linux).

```sh
docker build -f deploy/simulator/Dockerfile -t marine-instrument-lab:local .
docker network create nmea-lab
mkdir -p deploy/simulator/data
docker compose -f deploy/simulator/docker-compose.yml up -d
```

Open http://127.0.0.1:8080. By default there is no password. To enable HTTP
Basic authentication, put a password of at least 12 characters in
`deploy/simulator/data/admin-password.txt` and restart the simulator. The
username is `admin`. Keep this network isolated from physical gateways. Never
publish the unauthenticated RAW stream or the manager to the internet.

## Optional Signal K

Start the independent Signal K project using
`docker compose -f deploy/signalk/docker-compose.yml up -d`. Complete setup
at http://127.0.0.1:3000. Add a Yacht Devices RAW TCP (NMEA 2000) connection
to host `nmea-simulator` port `2223` on the shared `nmea-lab` Docker network.
Disable other demo feeds. For an automated check with disposable containers
and temporary data use `node scripts/smoke-simulator.mjs marine-instrument-lab:local`.

`SIM_IMAGE` overrides the default local image. `SIM_DATA`, `SIGNALK_DATA`
and `LAB_NETWORK` override storage paths and network name. Keep local
overrides and data outside version control. Back up both data directories
before upgrades. Older versions cannot read multi-boat files.
