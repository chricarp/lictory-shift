#!/bin/sh
# Puts back what backup.sh saved, here or on a new machine: sh restore.sh <file> [--yes]
# What is here now is saved first. --yes does not ask. A PostgreSQL of your own, which .env here names, stays as
# it is, unless the backup has a database: then that takes the place of what Shift keeps there.
set -eu
fail() { echo "$*" >&2; exit 1; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-8; }
case "${1:-}" in ''|-*) echo "Usage: sh restore.sh <file> [--yes]" >&2; exit 64 ;; esac
[ -r "$1" ] || fail "Cannot read $1."
file=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "$0")"
sh database.sh rules
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xf "$file" -C "$work" 2>/dev/null || fail "$file is no backup of Shift, or it is damaged."
[ -s "$work/.env" ] || fail "$file is no backup of Shift."
sh database.sh rules "$work"
here= own= dump=
if grep -q '^SHIFT_URL=' .env 2>/dev/null; then here=1; fi
[ ! -s "$work/shift.dump" ] || dump=1
if sh database.sh own; then
  own=1
  { grep -v '^SHIFT_DATABASE_URL' "$work/.env"; grep '^SHIFT_DATABASE_URL' .env; } > "$work/env"
  mv "$work/env" "$work/.env"
elif sh database.sh own "$work"; then
  own=1
  [ -z "$here" ] || fail "This backup is of a Shift with a PostgreSQL of your own. Write its SHIFT_DATABASE_URL into $(pwd)/.env and run this again. Nothing changed."
fi
[ -n "$dump$own" ] || fail "$file is no backup of Shift: it has no database."

# A backup without keys names them by fingerprint. They come from the .env here.
missing=
while read -r name print; do
  [ -n "$name" ] || continue
  found=
  for from in SHIFT_ENCRYPTION_KEY SHIFT_ENCRYPTION_KEY_OLD SHIFT_SECRET; do
    key=$(sed -n "s/^$from=//p" .env 2>/dev/null | tail -1)
    [ -z "$key" ] || [ "$(printf %s "$key" | sum256)" != "$print" ] || found=$key
  done
  if [ -n "$found" ]; then echo "$name=$found" >> "$work/.env"; else missing="$missing $name ($print)"; fi
done <<KEYS
$(cat "$work/KEYS" 2>/dev/null)
KEYS
[ -z "$missing" ] || fail "This backup needs its keys:$missing. Write them as NAME=value into $(pwd)/.env and run this again. The .env it was made from has them. Nothing changed."

sql() { docker compose exec -T postgres psql -qtAU shift -v ON_ERROR_STOP=1 "${2:-postgres}" -c "$1"; }
settle() {
  for part in .env ca.pem compose.yaml compose.override.yaml Caddyfile VERSION workspace-tls; do
    [ -e "$work/$part" ] || continue
    rm -rf "$part"; cp -R "$work/$part" "$part"
  done
  [ ! -e VERSION ] || sed -n 's/^SHIFT_IMAGE=//p' .env > IMAGE
  chmod 644 ca.pem compose.yaml Caddyfile 2>/dev/null || true
}
running=
stay() { [ -z "$running" ] || docker compose start hub >/dev/null 2>&1 || true; fail "$1 Nothing changed."; }

# Your own can hold everything also when this server is new.
if [ -n "$here" ] || [ -n "${own:+$dump}" ]; then
  if [ "${2:-}" != --yes ]; then
    what="the database and settings in $(pwd)"
    if [ -n "$own" ]; then
      what="the settings in $(pwd)"
      [ -z "$dump" ] || what="$what and all that Shift keeps in your PostgreSQL"
    fi
    printf 'This replaces %s. Go on? [y/N] ' "$what"
    read -r answer || answer=
    case "$answer" in y|Y|yes) ;; *) fail "Nothing changed." ;; esac
  fi
fi
saved=backups/before-restore-$(date +%Y-%m-%d-%H%M%S).tar
if [ -n "$own" ]; then
  if [ -n "$here" ]; then
    running=$(docker compose ps --quiet --status running hub 2>/dev/null || true)
    docker compose stop hub || stay "Could not stop the hub."
  else settle; fi
  if [ -n "$dump" ]; then
    state=$(sh database.sh check) || stay "Shift cannot use this PostgreSQL."
    if [ "$state" = ready ]; then sh database.sh alone || stay "This would replace its data."; fi
    export SHIFT_ALONE=1
    sh backup.sh "$saved" --with-keys --with-database || stay "Could not save what is there."
    sh database.sh load < "$work/shift.dump" || stay "The backup does not go in completely."
    echo "Restored the database of $(basename "$file")."
  else
    [ -z "$here" ] || sh backup.sh "$saved" --with-keys || stay "Could not save what is here."
    echo "This backup has no database. Yours stays as it is."
  fi
  [ -z "$here" ] || settle
  echo "Restored the settings of $(basename "$file")."
  sh setup.sh && exit
  [ ! -e "$saved" ] || echo "To go back to what was here: sh restore.sh $saved" >&2
  exit 1
fi

if [ -n "$here" ]; then
  running=$(docker compose ps --quiet --status running hub 2>/dev/null || true)
  docker compose stop hub || stay "Could not stop the hub."
  docker compose up --detach --wait postgres || stay "The database that is here does not start, so it cannot be saved first."
  sh backup.sh "$saved" --with-keys || stay "Could not save what is here."
else
  saved=
  settle
  docker compose up --detach --wait postgres
fi

# It goes in beside the database that is here, which stays until Shift runs with the new one.
sql "drop database if exists shift_restored with (force)"
sql "create database shift_restored"
docker compose exec -T postgres pg_restore -U shift -d shift_restored --no-owner --exit-on-error < "$work/shift.dump" &&
  sql "select count(*) from organization" shift_restored >/dev/null &&
  # How old the backups of back then were says nothing about now.
  sql "delete from worker_pass where id like 'backup%'" shift_restored || {
  sql "drop database if exists shift_restored with (force)" || true
  stay "The backup does not go in completely."
}
[ -z "$here" ] || settle
docker compose up --detach --wait postgres
old=shift_before_$(date +%Y%m%d%H%M%S)
aside=
if [ -n "$(sql "select 1 from pg_database where datname = 'shift'")" ]; then aside="alter database shift rename to $old;"; fi
# One transaction. A volume from before also keeps the password it was made with.
sql "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'shift'" >/dev/null
sql "$aside alter database shift_restored rename to shift; alter user shift password '$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)'"
echo "Restored $(basename "$file")."
sh setup.sh || {
  [ -z "$aside" ] || echo "The database from before is still there, as $old.${saved:+ To go back to it: sh restore.sh $saved}" >&2
  exit 1
}
[ -n "$aside" ] || exit 0
if [ -n "$saved" ] || [ "$(sql "select count(*) from pg_class where relnamespace = 'public'::regnamespace" "$old")" = 0 ]; then
  sql "drop database $old with (force)"
else
  echo "There was a database from an earlier installation. It is kept as $old. To delete it: docker compose exec postgres dropdb -U shift $old"
fi
