#!/bin/sh
# Puts back what backup.sh saved, here or on a new machine: sh restore.sh <file> [--yes]
# What is here now is saved first. --yes does not ask.
set -eu
fail() { echo "$*" >&2; exit 1; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-8; }
case "${1:-}" in ''|-*) echo "Usage: sh restore.sh <file> [--yes]" >&2; exit 64 ;; esac
[ -r "$1" ] || fail "Cannot read $1."
file=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "$0")"
sh database.sh compose.override.yaml
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xf "$file" -C "$work" 2>/dev/null || fail "$file is no backup of Shift, or it is damaged."
[ -s "$work/shift.dump" ] && [ -s "$work/.env" ] || fail "$file is no backup of Shift."
sh database.sh "$work/compose.override.yaml"
# The hub never used this one, and setup.sh refuses it.
grep -v SHIFT_DATABASE_URL "$work/.env" > "$work/env"
mv "$work/env" "$work/.env"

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

here= saved=
if grep -q '^SHIFT_URL=' .env 2>/dev/null; then here=1; fi
if [ -n "$here" ]; then
  if [ "${2:-}" != --yes ]; then
    printf 'This replaces the database and settings in %s. Go on? [y/N] ' "$(pwd)"
    read -r answer || answer=
    case "$answer" in y|Y|yes) ;; *) fail "Nothing changed." ;; esac
  fi
  running=$(docker compose ps --quiet --status running hub 2>/dev/null || true)
  docker compose stop hub || stay "Could not stop the hub."
  docker compose up --detach --wait postgres || stay "The database that is here does not start, so it cannot be saved first."
  saved=backups/before-restore-$(date +%Y-%m-%d-%H%M%S).tar
  sh backup.sh "$saved" --with-keys || stay "Could not save what is here."
else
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
sh setup.sh || [ $? = 3 ] || {
  [ -z "$aside" ] || echo "The database from before is still there, as $old.${saved:+ To go back to it: sh restore.sh $saved}" >&2
  exit 1
}
[ -n "$aside" ] || exit 0
if [ -n "$saved" ] || [ "$(sql "select count(*) from pg_class where relnamespace = 'public'::regnamespace" "$old")" = 0 ]; then
  sql "drop database $old with (force)"
else
  echo "There was a database from an earlier installation. It is kept as $old. To delete it: docker compose exec postgres dropdb -U shift $old"
fi
