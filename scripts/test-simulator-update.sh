#!/bin/sh
# Exercise the real Compose .env/config parser. All daemon calls are fakes.
set -eu

if [ "${0##*/}" = docker ]; then
    if [ -f docker-compose.override.yml ]; then
        case "$*" in
            "compose -f docker-compose.yml -f docker-compose.override.yml "*|inspect*|image*) ;;
            *) echo "Lost Compose override: $*" >&2; exit 1 ;;
        esac
    fi
    case "$*" in
        *" config "*) exec "$cli" "$@" ;;
        *" ps "*) echo simulator ;;
        inspect*Mounts*) echo "$bind" ;;
        inspect*Health*) cat health ;;
        inspect*Image*) cat running ;;
        "image tag "*) echo "$3" > "$4" ;;
        "image inspect "*) cat "${5##*/}" ;;
        *" pull nmea-simulator")
            [ "$SIM_IMAGE" = "$expected" ] && [ "$SIM_DATA" = "$bind" ] || exit 2
            [ "$fault" != pull ] || exit 1
            echo sha256:new > "${SIM_IMAGE##*/}" ;;
        *" stop nmea-simulator") echo stopped > health ;;
        *" start nmea-simulator") echo healthy > health ;;
        *" up "*"--pull never "*"--wait --wait-timeout "*" nmea-simulator")
            cat "${SIM_IMAGE##*/}" > running
            echo healthy > health
            if [ "$SIM_IMAGE" = "$expected" ]; then
                echo migrated > "$bind/devices.json"
                [ "$fault" != start ] || exit 1
                if [ "$fault" = health ]; then echo unhealthy > health; fi
            fi ;;
        *) echo "Unexpected docker $*" >&2; exit 2 ;;
    esac
    exit 0
fi

unset SIM_IMAGE SIM_DATA SIM_RAW_HOST SIM_HTTP_BIND
cli=$(command -v docker)
CDPATH='' cd -P "$(dirname "$0")"
root=$(mktemp -d "$PWD/simulator-test.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
cp "${0##*/}" "$root/docker"
cp ../deploy/simulator/update.sh ../deploy/simulator/docker-compose.yml \
    ../deploy/simulator/docker-compose.bonjour.yml "$root/"
chmod +x "$root/docker" "$root/update.sh"
cd "$root"
export PATH="$root:$PATH" cli bind="$root/custom data" expected=registry.test:sim fault=
[ "$(command -v docker)" = "$root/docker" ]
mkdir "$bind"
echo old > "$bind/devices.json"
echo secret > "$bind/admin-password.txt"
echo unrelated > "$bind/keep"
echo sha256:old > running
echo healthy > health
cat > original <<'EOF'
SIM_IMAGE=registry.test:sim
SIM_DATA="./custom data"
OTHER="$(touch sourced)"
EOF
cp original .env

reject() {
    if ./update.sh "$@"; then echo "Expected a failure" >&2; exit 1; fi
    [ "$(cat running)" = sha256:old ]
    [ "$(cat health)" = healthy ]
    [ "$(cat "$bind/devices.json")" = old ]
}

(SIM_DATA=./wrong reject)
(fault=pull reject)
mv "$bind/admin-password.txt" "$bind/password"
ln -s password "$bind/admin-password.txt"
reject
mv "$bind/password" "$bind/admin-password.txt"
(fault=start reject)
(fault=health reject)
set -- .simulator-updates/update.*/restored
[ "$#" = 2 ]
./update.sh
state=.simulator-updates
backup=$state/$(cat "$state/previous")
[ "$(cat running)" = sha256:new ]
[ "$(cat "$backup/admin-password.txt")" = secret ]
[ "$(cat "$backup/devices.json")" = old ]
./update.sh update
[ "$backup" = "$state/$(cat "$state/previous")" ]
echo changed > "$bind/admin-password.txt"
if SIM_DATA=./wrong ./update.sh rollback; then exit 1; fi
[ "$(cat "$bind/devices.json")" = migrated ]
./update.sh rollback
[ "$(cat "$backup"/before-rollback.*/devices.json)" = migrated ]
[ "$(cat "$bind/admin-password.txt")" = changed ]
[ "$(cat "$bind/keep")" = unrelated ]
reject rollback
cmp .env original
[ ! -e sourced ]
# Check the actual opt-in port mapping and updater without starting any services.
"$cli" compose config --format json | node -e '
  const services = JSON.parse(require("node:fs").readFileSync(0)).services;
  const ports = services["nmea-simulator"].ports;
  if (services["lab-bonjour"] || ports.length !== 1 || ports[0].host_ip !== "127.0.0.1") process.exit(1);
'
cp docker-compose.bonjour.yml docker-compose.override.yml
if "$cli" compose config -q; then echo "Missing SIM_RAW_HOST was accepted"; exit 1; fi
export SIM_RAW_HOST=192.0.2.42
"$cli" compose config --format json | node -e '
  const services = JSON.parse(require("node:fs").readFileSync(0)).services;
  const sim = services["nmea-simulator"], relay = services["lab-bonjour"];
  const host = port => sim.ports.find(p => p.target === port)?.host_ip;
  if (host(8080) !== "127.0.0.1" || host(2223) !== process.env.SIM_RAW_HOST ||
      sim.environment.SIM_BONJOUR !== "relay" || !("lab" in sim.networks) ||
      relay.network_mode !== "host" || relay.environment.SIM_RAW_HOST !== host(2223)) process.exit(1);
'
mv .env previous-env
mv "$bind" data
bind=$root/data
expected=ghcr.io/privatecay/marine-equipment-simulator:latest
./update.sh
[ "$(cat running)" = sha256:new ]
[ ! -e .env ]
echo "Simulator updater tests passed"
