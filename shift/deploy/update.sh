#!/bin/sh
# Brings Shift to another version: sh update.sh [version | file of the release]
# Saves everything first, and goes back by itself when the new version does not start.
set -eu
cd "$(dirname "$0")"
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
releases=https://github.com/chricarp/lictory-shift/releases
[ -e .env ] || fail "Shift is not set up here. Start with setup.sh."
[ -e VERSION ] || fail "This is a checkout. Use git pull, then sh backup.sh and sh setup.sh."
image() { sed -n 's/^SHIFT_IMAGE=//p' .env; }

# In brackets, so the shell has read all of it before the files change.
{
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  case "${1:-}" in
    -*) echo "Usage: sh update.sh [version | file of the release]" >&2; exit 64 ;;
    *.tar.gz) cp "$1" "$work/release.tar.gz" ;;
    *)
      from=latest/download
      [ -z "${1:-}" ] || from=download/shift-v$1
      curl -fsSL "$releases/$from/lictory-shift.tar.gz" -o "$work/release.tar.gz" ||
        fail "Cannot get the release. See $releases, or download it and name the file." ;;
  esac
  tar -xzf "$work/release.tar.gz" -C "$work" || fail "The release is damaged."
  new=$work/lictory-shift
  [ -s "$new/VERSION" ] || fail "This is no release of Shift."
  from=$(cat VERSION) to=$(cat "$new/VERSION")
  [ "$from" != "$to" ] || { say "This is version $to already."; exit; }

  # The long part, while everything still runs.
  case "$(image)" in
    ghcr.io/chricarp/lictory-shift:*) docker pull --quiet "ghcr.io/chricarp/lictory-shift:$to" >/dev/null || fail "Cannot get version $to. Nothing changed." ;;
  esac
  say "Saving version $from. Running jobs go on without the hub."
  docker compose stop hub
  backup=backups/before-$to-$(date +%Y-%m-%d-%H%M%S).tar
  sh backup.sh "$backup" || { docker compose start hub; fail "No backup, so no update. Nothing changed."; }
  for part in "$new"/*; do
    name=$(basename "$part")
    # What you own stays.
    [ "$name" != ca.pem ] || continue
    cp "$part" "$name.next"; mv "$name.next" "$name"
  done
  if sh setup.sh; then
    say "Updated from $from to $to. Machines follow by themselves."
  else
    say "Version $to did not start. Going back to $from."
    sh restore.sh "$backup" --yes && say "Version $from runs again. Nothing was lost." ||
      say "That failed too. Your data is in $(pwd)/$backup."
    exit 1
  fi
  exit
}
