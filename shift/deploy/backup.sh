#!/bin/sh
# Saves everything Shift needs in one file: sh backup.sh [file]
# The file holds the keys that decrypt stored credentials. Keep it like a password.
set -eu
cd "$(dirname "$0")"
fail() { echo "$*" >&2; exit 1; }
[ -e .env ] || fail "Shift is not set up here: there is no $(pwd)/.env."
umask 077
file=${1:-backups/lictory-shift-$(date +%Y-%m-%d-%H%M%S).tar}
mkdir -p "$(dirname "$file")"
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -f "$file.part"' EXIT
docker compose exec -T postgres pg_dump -U shift -Fc shift > "$work/shift.dump" ||
  fail "PostgreSQL gave no backup. Does it run? docker compose ps"
for part in .env ca.pem compose.yaml compose.override.yaml Caddyfile VERSION workspace-tls; do
  [ ! -e "$part" ] || cp -R "$part" "$work/"
done
tar -cf "$file.part" -C "$work" .
mv "$file.part" "$file"
echo "Saved $file ($(du -h "$file" | cut -f1)). It holds the keys: keep it safe, and not only on this machine."
