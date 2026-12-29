#!/bin/sh
# Run the simulator from source on a Mac: RAW TCP on the LAN with Bonjour,
# rebuilt and restarted on every save. The manager stays on 127.0.0.1:8080.
# Override any SIM_* variable; SIM_CZONE=off disables CZone switching.
set -eu
cd "$(dirname "$0")/.."

SIM_RAW_HOST=${SIM_RAW_HOST:-$(ipconfig getifaddr en0 || ipconfig getifaddr en1 || :)}
[ -n "$SIM_RAW_HOST" ] || { echo "lab: no LAN address on en0 or en1; set SIM_RAW_HOST" >&2; exit 1; }
SIM_DATA_DIR=${SIM_DATA_DIR:-$HOME/.local/share/marine-equipment-simulator}
mkdir -p -m 700 "$SIM_DATA_DIR"
if [ -z "${SIM_CZONE_CONFIG:-}" ] && [ -f "$SIM_DATA_DIR/czone.json" ]; then
  export SIM_CZONE_CONFIG="$SIM_DATA_DIR/czone.json"
fi
export SIM_RAW_HOST SIM_DATA_DIR
export SIM_BONJOUR="${SIM_BONJOUR:-on}" SIM_CZONE="${SIM_CZONE:-standard}"

pnpm build
trap 'kill $(jobs -p) 2>/dev/null || :' EXIT
trap 'exit 130' INT TERM
pnpm exec tsc -w -p packages/nmea-sim/tsconfig.json --preserveWatchOutput &
pnpm exec tsc -w -p apps/simulator/tsconfig.json --preserveWatchOutput &

echo "lab: RAW on $SIM_RAW_HOST:2223, manager on http://127.0.0.1:8080, data in $SIM_DATA_DIR, CZone $SIM_CZONE"
cd apps/simulator
node --watch-path=dist --watch-path=../../packages/nmea-sim/dist dist/main.js
