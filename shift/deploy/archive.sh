#!/bin/sh
# Packs what an installation needs, so nobody clones the repository: sh archive.sh <version> <folder>
set -eu
[ $# = 2 ] || { echo "Usage: sh archive.sh <version> <folder>" >&2; exit 64; }
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/lictory-shift"
cp compose.yaml Caddyfile setup.sh backup.sh restore.sh update.sh ../LICENSE "$work/lictory-shift/"
echo "$1" > "$work/lictory-shift/VERSION"
tar -czf "$out/lictory-shift.tar.gz" -C "$work" lictory-shift
# The trial takes the images of the same version.
sed "s/^VERSION=.*/VERSION=$1/" try.sh > "$out/try.sh"
echo "$out/lictory-shift.tar.gz $out/try.sh"
