#!/bin/sh
# Brings Shift to another version: sh update.sh [version | file of the release]
# Saves everything first, and goes back by itself when the new version does not start.
set -eu
cd "$(dirname "$0")"
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
releases=https://github.com/chricarp/lictory-shift/releases
# Who may have built a release: the release workflow of this repository, from a version's tag.
workflow=chricarp/lictory-shift/.github/workflows/shift-release.yml
# Refuses a file that is not what the release says, and says how far it could tell.
check() {
  want=$(sed -n 's/^\([0-9a-f]\{64\}\)  lictory-shift.tar.gz$/\1/p' "$work/SHA256SUMS" 2>/dev/null || true)
  [ -n "$want" ] || fail "No checksum for this file. Put SHA256SUMS of the same release next to it."
  [ "$(sum256 "$1")" = "$want" ] || fail "The file does not match its checksum. Nothing changed."
  proof=$work/attestation.json
  if [ ! -s "$proof" ]; then say "Checksum is right. Who built it was not checked: attestation.json is missing."
  elif command -v cosign >/dev/null; then
    cosign verify-blob-attestation --new-bundle-format --bundle "$proof" --type slsaprovenance1 \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github.com/$workflow@refs/tags/shift-v" "$1" >/dev/null 2>"$work/said" ||
      { cat "$work/said" >&2; fail "This file was not built by $workflow. Nothing changed."; }
    say "Checksum is right, and cosign confirms that $workflow built it."
  elif command -v gh >/dev/null; then
    gh attestation verify "$1" --bundle "$proof" --repo chricarp/lictory-shift --signer-workflow "$workflow" >/dev/null 2>"$work/said" ||
      { cat "$work/said" >&2; fail "This file was not built by $workflow. Nothing changed."; }
    say "Checksum is right, and gh confirms that $workflow built it."
  else say "Checksum is right. With cosign or gh installed this also checks who built it."; fi
}
[ -e .env ] || fail "Shift is not set up here. Start with setup.sh."
[ -e VERSION ] || fail "This is a checkout. Use git pull, then sh backup.sh and sh setup.sh."
image() { sed -n 's/^SHIFT_IMAGE=//p' .env; }

# In brackets, so the shell has read all of it before the files change.
{
  work=$(mktemp -d)
  at=
  # Whatever ends this too early, the version before runs again. Nothing interrupts that.
  ended() {
    status=$?
    trap '' INT TERM HUP PIPE
    set +e
    rm -rf "$work"
    [ -z "$at" ] || rm -f ./*.next
    case "$at" in
      saving) docker compose start hub; say "Nothing changed." ;;
      changing)
        say "Version $to did not start. Going back to $from."
        # The database starts with the file it ran with before, whatever is wrong with the new one.
        tar -xf "$backup" ./compose.yaml
        sh restore.sh "$backup" --yes && say "Version $from runs again. Nothing was lost." ||
          say "That failed too. Your data is in $(pwd)/$backup."
        status=1 ;;
    esac
    exit $status
  }
  trap ended EXIT
  trap 'exit 130' INT TERM
  # Nobody listens any more, and that must not stop the way back.
  trap 'exec >/dev/null 2>&1; exit 129' HUP PIPE
  case "${1:-}" in
    -*) echo "Usage: sh update.sh [version | file of the release]" >&2; exit 64 ;;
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
  # Beside the old files, so a full disk shows now. Later they only change names.
  for part in "$new"/*; do
    name=$(basename "$part")
    # What you own stays.
    [ "$name" = ca.pem ] || cp "$part" "$name.next" || fail "Cannot write $(pwd)/$name.next. Nothing changed."
  done
  say "Saving version $from. Running jobs go on without the hub."
  backup=backups/before-$to-$(date +%Y-%m-%d-%H%M%S).tar
  at=saving
  docker compose stop hub
  sh backup.sh "$backup" || fail "No backup, so no update."
  at=changing
  for part in *.next; do [ "$part" = VERSION.next ] || mv "$part" "${part%.next}"; done
  sh setup.sh
  # Last: until here the same command does all of it again.
  mv VERSION.next VERSION
  at=
  say "Updated from $from to $to. Machines follow by themselves."
  exit
}
