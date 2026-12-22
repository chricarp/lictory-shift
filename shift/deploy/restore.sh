#!/bin/sh
# Puts back what backup.sh saved, here or on a new machine: sh restore.sh <file> [--yes]
# What is here now is saved first. --yes does not ask.
set -eu
fail() { echo "$*" >&2; exit 1; }
case "${1:-}" in ''|-*) echo "Usage: sh restore.sh <file> [--yes]" >&2; exit 64 ;; esac
[ -r "$1" ] || fail "Cannot read $1."
file=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "$0")"
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xf "$file" -C "$work" 2>/dev/null || fail "$file is no backup of Shift, or it is damaged."
[ -s "$work/shift.dump" ] && [ -s "$work/.env" ] || fail "$file is no backup of Shift."

if [ -e .env ]; then
  if [ "${2:-}" != --yes ]; then
    printf 'This replaces the database and settings in %s. Go on? [y/N] ' "$(pwd)"
    read -r answer || answer=
    case "$answer" in y|Y|yes) ;; *) fail "Nothing changed." ;; esac
  fi
  if [ -n "$(docker compose ps --quiet --status running postgres 2>/dev/null)" ]; then
    sh backup.sh "backups/before-restore-$(date +%Y-%m-%d-%H%M%S).tar" || fail "Could not save what is here. Nothing changed."
  fi
  docker compose stop hub >/dev/null 2>&1 || true
fi
for part in .env ca.pem compose.yaml compose.override.yaml Caddyfile VERSION workspace-tls; do
  [ -e "$work/$part" ] || continue
  rm -rf "$part"; cp -R "$work/$part" "$part"
done
chmod 644 ca.pem compose.yaml Caddyfile 2>/dev/null || true

docker compose up --detach --wait postgres
sql() { docker compose exec -T postgres psql -qU shift -v ON_ERROR_STOP=1 postgres -c "$1"; }
# A volume from before keeps the password it was made with.
sql "alter user shift password '$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)'"
sql "drop database if exists shift with (force)"
sql "create database shift"
docker compose exec -T postgres pg_restore -U shift -d shift --no-owner --exit-on-error < "$work/shift.dump" ||
  fail "The backup did not go in completely. What was here before is in backups/."
echo "Restored $(basename "$file")."
sh setup.sh
