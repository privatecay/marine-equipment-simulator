#!/bin/sh
# Update an existing standalone simulator. Never source or edit .env.
set -eu
umask 077
CDPATH='' cd -P "$(dirname "$0")"
service=nmea-simulator
state=$PWD/.simulator-updates

die() { echo "update: $*" >&2; exit 1; }
compose() {
    # Match normal `docker compose up` so the optional LAN port survives a recreation.
    if [ -f docker-compose.override.yml ]; then
        set -- -f docker-compose.override.yml "$@"
    fi
    docker compose -f docker-compose.yml "$@"
}
start() {
    SIM_IMAGE=$1 compose up -d --no-deps --pull never --force-recreate \
        --wait --wait-timeout 120 "$service" || return 1
    cid=$(compose ps -q "$service") || return 1
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$cid")" = healthy ]
}

action=${1-update}
case $action in
    update|rollback) ;;
    *) die "usage: $0 [update|rollback]" ;;
esac
[ "$#" -le 1 ] || die "usage: $0 [update|rollback]"
[ ! -L "$state" ] || die "unsafe state directory"
mkdir -p "$state"
mkdir "$state/lock" || die "check for another updater or a stale lock"
restart=no
trap 'if [ "$restart" = yes ]; then compose start "$service" || :; fi; rmdir "$state/lock"' EXIT
trap 'exit 1' HUP INT TERM

# Use the actual bind, not a shell interpretation of the Compose env file.
if [ "$action" = rollback ]; then
    cid=$(compose ps -a -q "$service")
else
    cid=$(compose ps -q "$service")
fi
if [ -n "$cid" ]; then
    mounted=$(docker inspect -f '{{range .Mounts}}{{if and (eq .Destination "/data") (eq .Type "bind")}}{{.Source}}{{end}}{{end}}' "$cid")
fi
if [ "$action" = rollback ]; then
    [ -f "$state/previous" ] || die "no previous update"
    read -r name < "$state/previous"
    case $name in */*|.*|'') die "invalid backup name" ;; esac
    backup=$state/$name
    IFS= read -r data < "$backup/bind"
    [ -z "$cid" ] || [ "$mounted" = "$data" ] || die "container bind changed"
else
    [ -n "$cid" ] || die "start the simulator before updating"
    data=$mounted
fi
case $data in /?*) ;; *) die "expected a local /data bind mount" ;; esac
dir=$(cd -P "$data" && pwd -P)
case "$dir/" in //|"$state/"*) die "unsafe data directory" ;; esac
case "$state/" in "$dir/"*) die "backup directory inside data" ;; esac
[ -w "$dir" ] || die "cannot restore to $dir"
# Compose normalizes relative paths. A different hash means that bringing
# the service back up would mount something other than what we backed up.
config=$(compose config --hash "$service")
bound=$(SIM_DATA=$data compose config --hash "$service")
[ -n "$config" ] && [ "$config" = "$bound" ] || die "SIM_DATA differs from the deployed bind"
export SIM_DATA="$data"
file=$data/devices.json

rollback() {
    read -r previous < "$backup/image"
    IFS= read -r original < "$backup/directory"
    [ "$dir" = "$original" ] || die "data directory changed"
    id=$(docker image inspect -f '{{.Id}}' "$previous")
    [ "$previous" = "marine-equipment-simulator-rollback:${id#sha256:}" ] || die "rollback tag changed"
    [ -f "$backup/devices.json" ] || die "missing backup"
    compose stop "$service"
    # Replace only simulator state, never the directory or the current password.
    if [ -e "$file" ] || [ -L "$file" ]; then
        [ -f "$file" ] && [ ! -L "$file" ] || die "unsafe devices.json"
        saved=$(mktemp -d "$backup/before-rollback.XXXXXXXX")
        cp -p "$file" "$saved/devices.json"
    fi
    tmp=$(mktemp "$data/.restore.XXXXXXXX")
    cp -p "$backup/devices.json" "$tmp"
    mv "$tmp" "$file"
    start "$previous" || die "rollback failed health check; recovery files in $backup"
    mv "$state/previous" "$backup/restored"
    echo "Restored $previous and devices.json from $backup"
}

if [ "$action" = rollback ]; then
    rollback
    exit 0
fi

[ -f "$file" ] && [ ! -L "$file" ] || die "expected a regular devices.json"
old=$(docker inspect -f '{{.Image}}' "$cid")
previous=marine-equipment-simulator-rollback:${old#sha256:}
docker image tag "$old" "$previous"
# Let Compose resolve SIM_IMAGE even on older installs with a local default.
target=$(compose -f - config --images "$service" <<'EOF'
services:
  nmea-simulator:
    image: ${SIM_IMAGE:-ghcr.io/privatecay/marine-equipment-simulator:latest}
EOF
)
SIM_IMAGE=$target compose pull "$service"
new=$(docker image inspect -f '{{.Id}}' "$target")
if [ "$new" = "$old" ]; then
    echo "Already running $target ($new)"
    exit 0
fi

backup=$(mktemp -d "$state/update.XXXXXXXX")
printf '%s\n' "$previous" > "$backup/image"
printf '%s\n' "$data" > "$backup/bind"
printf '%s\n' "$dir" > "$backup/directory"
restart=yes
compose stop "$service"
cp -p "$file" "$backup/devices.json"
if [ -f "$data/admin-password.txt" ]; then
    [ ! -L "$data/admin-password.txt" ] || die "unsafe password symlink"
    cp -p "$data/admin-password.txt" "$backup/"
fi
printf '%s\n' "${backup##*/}" > "$state/lock/previous"
mv "$state/lock/previous" "$state/previous"
restart=no
echo "Sensitive backup: $backup"
if ! start "$target"; then
    echo "Upgrade failed; rolling back" >&2
    rollback
    exit 1
fi
echo "Updated to $target ($new)"
