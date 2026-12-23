#!/bin/sh
# Saves the database and the settings in one file: sh backup.sh [file] [--with-keys]
# Without a file it is the one for every night: it goes under backups/, where the newest 14 stay, and
# Shift tells people when it fails. Any backup counts when Shift tells how old the last one is.
# SHIFT_BACKUP_COMMAND in .env then takes it somewhere else, and a copy that fails is a failed backup.
# The keys that open stored credentials stay out, so the file and the keys can be kept apart.
set -eu
cd "$(dirname "$0")"
sh database.sh compose.override.yaml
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
part=$file.$$.part
work=
# What the hub reads for its alerts and /metrics.
note() {
  docker compose exec -T postgres psql -qU shift shift -c "$1" >/dev/null 2>&1 ||
    echo "Could not note this in the database, so Shift may say that the backup failed." >&2
}
ended() {
  status=$?
  rm -rf "$work"; rm -f "$part"
  [ $status = 0 ] || [ -z "$nightly" ] || note "insert into worker_pass (id) values ('backup-failed') on conflict (id) do nothing"
}
trap ended EXIT
trap 'exit 130' INT TERM HUP
mkdir -p "$(dirname "$file")"
work=$(mktemp -d)
docker compose exec -T postgres pg_dump -U shift -Fc shift > "$work/shift.dump" ||
  fail "PostgreSQL gave no backup. Does it run? docker compose ps"
for name in .env ca.pem compose.yaml compose.override.yaml Caddyfile VERSION workspace-tls; do
  [ ! -e "$name" ] || cp -R "$name" "$work/"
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
tar -cf "$part" -C "$work" .
# The timer runs as root. Whoever owns the installation goes on using this folder.
case "$file" in backups/*) [ "$(id -u)" != 0 ] || chown "$(ls -nd . | awk '{ print $3 ":" $4 }')" backups "$part" || true ;; esac
mv "$part" "$file"
if [ -n "$nightly" ]; then
  # Only names that these scripts give, by the time in them. A pending rollback still needs its own.
  pending=$(cat .shift-update/backup 2>/dev/null || true)
  printf '%s\n' backups/lictory-shift-*.tar backups/before-*.tar |
    sed -nE 's#^backups/(lictory-shift|before-restore|before-[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?)-([0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6})(-[0-9]+)?\.tar$#\3 &#p' |
    sort -r | tail -n +15 | while read -r stamp old; do
      [ "$old" = "$pending" ] || rm -f "$old"
    done
  copy=$(sed -n 's/^SHIFT_BACKUP_COMMAND=//p' .env | tail -1)
  if [ -n "$copy" ]; then
    case "$copy" in *'{}'*) ;; *) fail "SHIFT_BACKUP_COMMAND needs {} where the file's name goes." ;; esac
    # As an argument, so no name can become part of the command.
    sh -c "$(printf %s "$copy" | sed 's/{}/"$1"/g')" sh "$file" ||
      fail "Saved $file, and SHIFT_BACKUP_COMMAND did not take it somewhere else: it is only on this machine."
  fi
fi
note "with ok as (delete from worker_pass where id = 'backup-failed') insert into worker_pass (id) values ('backup') on conflict (id) do update set at = now()"
echo "Saved $file ($(du -h "$file" | cut -f1)). $told, and neither only on this machine."
