#!/bin/sh
# Brings Shift to another version: sh update.sh [--unverified] [--snapshot-taken] [version | file of the release]
# Saves everything first, and goes back by itself when the new version does not start.
# --snapshot-taken is for a PostgreSQL of your own: you saved it, so this does not, and cannot put it back.
set -eu
cd "$(dirname "$0")"
sh database.sh rules
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
releases=https://github.com/chricarp/lictory-shift/releases
# Who may have built a release: the release workflow of this repository, from a version's tag.
workflow=chricarp/lictory-shift/.github/workflows/shift-release.yml
usage() { echo "Usage: sh update.sh [--unverified] [--snapshot-taken] [version | file of the release]" >&2; exit 64; }
unverified= snapshot=
while :; do
  case "${1:-}" in
    --unverified) unverified=1 ;;
    --snapshot-taken) snapshot=1 ;;
    -*) usage ;;
    *) break ;;
  esac
  shift
done
own=
if sh database.sh own; then own=1; fi
[ -z "$snapshot" ] || [ -n "$own" ] || fail "--snapshot-taken is for a PostgreSQL of your own. The one here is saved by this script."
[ $# -le 1 ] || usage
# Refuses a file that is not what the release says, or that somebody else built.
check() {
  want=$(sed -n 's/^\([0-9a-f]\{64\}\)  lictory-shift.tar.gz$/\1/p' "$work/SHA256SUMS" 2>/dev/null || true)
  [ -n "$want" ] || fail "No checksum for this file. Put SHA256SUMS of the same release next to it."
  [ "$(sum256 "$1")" = "$want" ] || fail "The file does not match its checksum. Nothing changed."
  [ "$by" != unverified ] || { say "Checksum is right. Who built it is not checked."; return; }
  proof=$work/attestation.json
  [ -s "$proof" ] || fail "attestation.json of this release is missing, so nothing says who built it. Nothing changed."
  case "$by" in
    cosign) cosign verify-blob-attestation --new-bundle-format --bundle "$proof" --type slsaprovenance1 \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github.com/$workflow@refs/tags/shift-v" "$1" ;;
    gh) gh attestation verify "$1" --bundle "$proof" --repo chricarp/lictory-shift --signer-workflow "$workflow" ;;
  esac >/dev/null 2>"$work/said" ||
    { cat "$work/said" >&2; fail "$by does not confirm that $workflow built this file. Nothing changed."; }
  say "Checksum is right, and $by confirms that $workflow built it."
}
[ -e .env ] || fail "Shift is not set up here. Start with setup.sh."
[ -e VERSION ] || fail "This is a checkout. Use git pull, then sh backup.sh and sh setup.sh."
image() { sed -n 's/^SHIFT_IMAGE=//p' .env; }

# In brackets, so the shell has read all of it before the files change.
{
  work=$(mktemp -d)
  at=
  stage=.shift-update
  record() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> updates.log; }
  # The old scripts must work even when their replacements do not.
  rollback() {
    touch "$stage/rollback" || return 1
    for part in "$stage"/before/*; do
      cp -p "$part" "$stage/back" && mv "$stage/back" "${part##*/}" || return 1
    done
    if sh restore.sh "$backup" --yes; then
      rm -rf "$stage" && record "$to -> $from went back" && say "Version $from runs again."
    elif [ -e "$stage/snapshot" ]; then
      # Trying again changes nothing before the snapshot is back.
      rm -rf "$stage"
      record "$to -> $from went back, without the database"
      say "The files and settings of $from are back. Version $to has changed your database, if the lines above say so. Then put your snapshot back and run: sh setup.sh"
    else return 1; fi
  }
  stuck() { say "Going back failed too. Your data is in $(pwd)/$backup. When the cause above is gone, go on with: sh update.sh"; }
  ended() {
    status=$?
    trap '' INT TERM HUP PIPE
    set +e
    rm -rf "$work"
    case "$at" in
      saving) docker compose start hub && rm -rf "$stage" ;;
      changing)
        if [ -e "$stage/VERSION.next" ]; then
          say "Version $to did not start. Going back to $from."
          rollback || stuck
          status=1
        fi ;;
    esac
    exit $status
  }
  # The remaining renames and setup can be repeated after a power cut, using the original backup.
  install() {
    at=changing
    for part in "$stage"/*.next; do
      name=${part##*/}
      case "$name" in VERSION.next|update.sh.next) continue ;; esac
      mv "$part" "${name%.next}"
    done
    sh setup.sh
    [ ! -e "$stage/update.sh.next" ] || mv "$stage/update.sh.next" update.sh
    mv "$stage/VERSION.next" VERSION
    at=
    rm -rf "$stage"
    say "Updated from $from to $to. Machines follow by themselves."
  }
  trap ended EXIT
  trap 'exit 130' INT TERM
  # Nobody listens any more, and that must not stop the way back.
  trap 'exec >/dev/null 2>&1; exit 129' HUP PIPE
  if [ -e "$stage/backup" ] && [ -e "$stage/VERSION.next" ]; then
    backup=$(cat "$stage/backup") from=$(cat VERSION) to=$(cat "$stage/VERSION.next")
    if [ -e "$stage/rollback" ]; then
      rollback && exit
      stuck
      exit 1
    fi
    install
  elif [ -d "$stage" ]; then
    [ ! -e "$stage/saving" ] || docker compose start hub
    rm -rf "$stage"
  fi
  # Whoever can replace a release can replace its checksums too. Only the attestation says who built it.
  if [ -n "$unverified" ]; then by=unverified
  elif command -v cosign >/dev/null; then by=cosign
  # Before 2.67 it can end well without having confirmed anything: CVE-2025-25204.
  elif gh=$(gh --version 2>/dev/null | sed -n 's/^gh version \([0-9.]*\).*/\1/p') &&
    [ "$(printf '%s\n' 2.67.0 "$gh" | sort -V | head -1)" = 2.67.0 ]; then by=gh
  else fail "Install cosign or gh 2.67 or newer, which check who built a release. Or go on without: --unverified"; fi
  case "${1:-}" in
    *.tar.gz)
      cp "$1" "$work/release.tar.gz"
      for part in SHA256SUMS attestation.json; do cp "$(dirname "$1")/$part" "$work/" 2>/dev/null || true; done ;;
    *)
      from=latest/download
      [ -z "${1:-}" ] || from=download/shift-v$1
      curl -fsSL "$releases/$from/lictory-shift.tar.gz" -o "$work/release.tar.gz" ||
        fail "Cannot get the release. See $releases, or download it and name the file."
      for part in SHA256SUMS attestation.json; do curl -fsSL "$releases/$from/$part" -o "$work/$part" || true; done ;;
  esac
  check "$work/release.tar.gz"
  tar -xzf "$work/release.tar.gz" -C "$work" || fail "The release is damaged."
  new=$work/lictory-shift
  [ -s "$new/VERSION" ] || fail "This is no release of Shift."
  from=$(cat VERSION) to=$(cat "$new/VERSION")
  [ "$from" != "$to" ] || { say "This is version $to already."; exit; }
  # 1.2.0-rc.1 comes before 1.2.0.
  if [ "$(printf '%s\n' "$from" "$to" | sed 's/-/~/' | sort -V | head -1 | sed 's/~/-/')" = "$to" ]; then
    say "Version $to is older than $from. If it cannot use the newer database, this goes back to $from by itself."
  fi

  # The long part, while everything still runs.
  case "$(image)" in
    ghcr.io/chricarp/lictory-shift:*) docker pull --quiet "$(cat "$new/IMAGE")" >/dev/null || fail "Cannot get version $to. Nothing changed." ;;
  esac
  with=
  if [ -n "$snapshot" ]; then
    say "If $to does not start, the files and settings of $from come back, and your database stays as $to left it. Then you put your snapshot back."
  elif [ -n "$own" ]; then
    sh database.sh dump --schema-only >/dev/null ||
      fail "Cannot save your database from here. Take a snapshot of it, then: sh update.sh --snapshot-taken. Nothing changed."
    with=--with-database
    say "Your database is saved from here first. If $to does not start, $from comes back with it."
  fi
  mkdir -m 700 "$stage"
  mkdir "$stage/before"
  for part in "$new"/*; do
    name=${part##*/}
    [ "$name" != ca.pem ] || continue
    [ ! -f "$name" ] || cp -p "$name" "$stage/before/"
    cp "$part" "$stage/$name.next" || fail "Cannot write $(pwd)/$stage/$name.next. Nothing changed."
  done
  say "Saving version $from. Running jobs go on without the hub."
  backup=backups/before-$to-$(date +%Y-%m-%d-%H%M%S)-$$.tar
  echo "$backup" > "$stage/saving"
  [ -z "$snapshot" ] || touch "$stage/snapshot"
  at=saving
  docker compose stop hub
  if [ -n "$own" ]; then sh database.sh alone; export SHIFT_ALONE=1; fi
  sh backup.sh "$backup" $with || fail "No backup, so no update.${with:+ With a snapshot that you took: sh update.sh --snapshot-taken}"
  mv "$stage/saving" "$stage/backup"
  record "$from -> $to sha256:$want $by"
  install
  exit
}
