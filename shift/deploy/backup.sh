#!/bin/sh
# Saves the database and the settings in one file: sh backup.sh [file] [--with-keys]
# Without a file it is the one for every night: it goes under backups/, where the newest 14 stay, and
# Shift tells people when it fails or stays away.
# The keys that open stored credentials stay out, so the file and the keys can be kept apart.
set -eu
cd "$(dirname "$0")"
sh database.sh
fail() { echo "$*" >&2; exit 1; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-8; }
[ -e .env ] || fail "Shift is not set up here: there is no $(pwd)/.env."
umask 077
file= all=
for given in "$@"; do
  case "$given" in
    --with-keys) all=1 ;;
    -*) echo "Usage: sh backup.sh [file] [--with-keys]" >&2; exit 64 ;;
    *) file=$given ;;
  esac
done
nightly=
if [ -z "$file" ]; then nightly=1 file=backups/lictory-shift-$(date +%Y-%m-%d-%H%M%S).tar; fi
work=
# What the hub reads for its alerts and /metrics.
note() {
  [ -z "$nightly" ] || docker compose exec -T postgres psql -qU shift shift -c "$1" >/dev/null 2>&1 ||
    echo "Could not note this in the database, so Shift may say that the backup failed." >&2
}
ended() {
  status=$?
  rm -rf "$work"; rm -f "$file.part"
  [ $status = 0 ] || note "insert into worker_pass (id) values ('backup-failed') on conflict (id) do nothing"
}
trap ended EXIT
mkdir -p "$(dirname "$file")"
work=$(mktemp -d)
docker compose exec -T postgres pg_dump -U shift -Fc shift > "$work/shift.dump" ||
  fail "PostgreSQL gave no backup. Does it run? docker compose ps"
for part in .env ca.pem compose.yaml compose.override.yaml Caddyfile VERSION workspace-tls; do
  [ ! -e "$part" ] || cp -R "$part" "$work/"
done
told="It holds the keys: keep it like a password"
if [ -z "$all" ]; then
  # Of each key only a fingerprint, so a restore can say which one it needs.
  for name in SHIFT_ENCRYPTION_KEY SHIFT_ENCRYPTION_KEY_OLD SHIFT_SECRET; do
    key=$(sed -n "s/^$name=//p" .env | tail -1)
    [ -z "$key" ] || echo "$name $(printf %s "$key" | sum256)" >> "$work/KEYS"
  done
  grep -Ev '^SHIFT_(ENCRYPTION_KEY|ENCRYPTION_KEY_OLD|SECRET)=' .env > "$work/.env" || true
  told="It holds passwords: keep it private. A restore needs SHIFT_ENCRYPTION_KEY and SHIFT_SECRET from .env too: keep them somewhere else"
fi
tar -cf "$file.part" -C "$work" .
mv "$file.part" "$file"
if [ -n "$nightly" ]; then
  note "with ok as (delete from worker_pass where id = 'backup-failed') insert into worker_pass (id) values ('backup') on conflict (id) do update set at = now()"
  # Sort all automatic archives by the time in their names. A pending rollback still needs its own.
  pending=$(cat .shift-update/backup 2>/dev/null || true)
  printf '%s\n' backups/lictory-shift-*.tar backups/before-*.tar |
    sed -nE 's#^backups/(lictory-shift|before-[-.a-zA-Z0-9]+)-([0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6})(-[0-9]+)?\.tar$#\2 &#p' |
    sort -r | tail -n +15 | while read -r stamp old; do
      [ "$old" = "$pending" ] || rm -f "$old"
    done
fi
echo "Saved $file ($(du -h "$file" | cut -f1)). $told, and neither only on this machine."
