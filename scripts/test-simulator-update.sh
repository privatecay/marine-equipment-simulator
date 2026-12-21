#!/bin/sh
# Exercise the real Compose .env/config parser. All daemon calls are fakes.
set -eu

if [ "${0##*/}" = docker ]; then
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

unset SIM_IMAGE SIM_DATA
cli=$(command -v docker)
CDPATH='' cd -P "$(dirname "$0")"
root=$(mktemp -d "$PWD/simulator-test.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
cp "${0##*/}" "$root/docker"
cp ../deploy/simulator/update.sh ../deploy/simulator/docker-compose.yml "$root/"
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
mv .env previous-env
mv "$bind" data
bind=$root/data
expected=ghcr.io/privatecay/marine-instrument-lab:latest
./update.sh
[ "$(cat running)" = sha256:new ]
[ ! -e .env ]
echo "Simulator updater tests passed"
