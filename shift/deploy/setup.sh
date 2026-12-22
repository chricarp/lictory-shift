#!/bin/sh
# Prepares and starts Lictory Shift on this machine: sh setup.sh https://shift.example.com [--proxy]
set -eu
cd "$(dirname "$0")"
url=${1:-}
case "$url" in
  https://*|http://localhost*|http://127.0.0.1*) ;;
  *) echo "Usage: sh setup.sh https://shift.example.com [--proxy]" >&2; exit 64 ;;
esac
command -v docker >/dev/null || { echo "Install Docker first: https://docs.docker.com/engine/install/" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Install the Docker Compose plugin first." >&2; exit 1; }
random() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
if [ ! -e .env ]; then
  domain=${url#*://}; domain=${domain%%[:/]*}
  # Without these keys the database cannot be read. Back this file up.
  (umask 077 && cat > .env <<ENV
SHIFT_URL=${url%/}
SHIFT_DOMAIN=$domain
SHIFT_SECRET=$(random)
SHIFT_ENCRYPTION_KEY=$(random)
POSTGRES_PASSWORD=$(random)
ENV
  )
  echo "Wrote $(pwd)/.env. Back it up: it holds the encryption key."
fi
[ "${2:-}" = "--proxy" ] && set -- --profile proxy || set --
docker compose "$@" up --detach --wait
docker compose logs hub --no-log-prefix 2>&1 | grep -o 'http[^" ]*/setup[^" ]*' | tail -1 || true
