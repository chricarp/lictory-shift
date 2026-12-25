#!/bin/sh
# Packs what an installation needs, so nobody clones the repository: sh archive.sh <version> <folder> [hub digest] [engine digest]
set -eu
[ $# = 2 ] || [ $# = 4 ] || { echo "Usage: sh archive.sh <version> <folder> [hub digest] [engine digest]" >&2; exit 64; }
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/lictory-shift"
cp compose.yaml Caddyfile prometheus-rules.yml database.sh setup.sh backup.sh restore.sh update.sh ../LICENSE "$work/lictory-shift/"
echo "$1" > "$work/lictory-shift/VERSION"
# With the digests, whoever checked these files has checked the images too.
echo "ghcr.io/chricarp/lictory-shift:$1${3:+@$3}" > "$work/lictory-shift/IMAGE"
# Unpacked by root, the files must not go to whoever has the builder's number there.
tar -czf "$out/lictory-shift.tar.gz" --owner=0 --group=0 --numeric-owner --mode=go-w -C "$work" lictory-shift
# The trial takes the images of the same version.
sed -e "s/^VERSION=.*/VERSION=$1/" -e "/^HUB=/s/VERSION}/VERSION${3:+@$3}}/" -e "/^ENGINE=/s/VERSION}/VERSION${4:+@$4}}/" try.sh > "$out/try.sh"
(cd "$out" && sha256sum lictory-shift.tar.gz try.sh > SHA256SUMS)
echo "$out/lictory-shift.tar.gz $out/try.sh $out/SHA256SUMS"
