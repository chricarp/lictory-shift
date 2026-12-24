#!/bin/sh
# Tries Lictory Shift on this machine, with Docker and nothing else: sh try.sh
# Everything is in containers and volumes named lictory-shift-try. `sh try.sh --remove` takes them away.
#
# Only for trying. The machine that runs the agents is a container that controls this Docker, which on
# Linux is as good as root here. The agents themselves never see Docker. An installation keeps the two
# apart: https://github.com/chricarp/lictory-shift/blob/shift/main/shift/docs/install.md
set -eu
VERSION=latest
HUB=${SHIFT_TRY_HUB:-ghcr.io/chricarp/lictory-shift:$VERSION}
ENGINE=${SHIFT_TRY_ENGINE:-ghcr.io/chricarp/lictory-shift-engine:$VERSION}
PORT=${SHIFT_TRY_PORT:-4800}
NAME=${SHIFT_TRY_NAME:-lictory-shift-try}
DIR=${SHIFT_TRY_DIR:-$HOME/.$NAME}
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
random() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
compose() { docker compose --project-directory "$DIR" "$@"; }
# The secrets are made once, or the database of an earlier start could not be read.
kept() { [ ! -e "$DIR/.env" ] || sed -n "s/^$1=//p" "$DIR/.env"; }

main() {
  command -v docker >/dev/null || fail "Docker is missing. Get it at https://docs.docker.com/get-started/get-docker/"
  docker compose version >/dev/null 2>&1 || fail "Docker Compose is missing. See https://docs.docker.com/compose/install/"
  docker info >/dev/null 2>&1 || fail "Docker does not answer. Start it, and check that you may use it: docker info"
  case "${1:-}" in
    '') ;;
    --remove)
      [ -e "$DIR/compose.yaml" ] || fail "There is no trial in $DIR."
      say "Removing the trial"
      # Stopping lets the machine clear away its jobs.
      node=$(compose cp machine:/machine/state/node.json - 2>/dev/null | tar -xOf - 2>/dev/null |
        sed -n 's/.*"nodeId":"\([A-Za-z0-9_-]*\)".*/\1/p') || true
      compose down --volumes --timeout 60
      # The coding agents it installed.
      [ -z "$node" ] ||
        for id in $(docker volume ls --quiet --filter "label=sh.lictory.shift.holder=$node"); do
          docker volume rm "$id"
        done >/dev/null
      say "Removed. What is left: the folder $DIR and the images $HUB and $ENGINE."
      return ;;
    *) echo "Usage: sh try.sh [--remove]" >&2; exit 64 ;;
  esac

  # Docker Desktop has its socket inside its own Linux, always here.
  socket=/var/run/docker.sock
  if [ "$(uname -s)" = Linux ]; then
    at=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}
    case "$at" in
      unix://*) socket=${at#unix://} ;;
      '') ;;
      *) fail "This Docker runs elsewhere ($at). Try Shift on that machine." ;;
    esac
  fi

  umask 077
  mkdir -p "$DIR"
  secret=$(kept SECRET) encryption=$(kept ENCRYPTION_KEY) database=$(kept DATABASE_PASSWORD) token=$(kept MACHINE_TOKEN)
  cat > "$DIR/.env" <<ENV
COMPOSE_PROJECT_NAME=$NAME
SECRET=${secret:-$(random)}
ENCRYPTION_KEY=${encryption:-$(random)}
DATABASE_PASSWORD=${database:-$(random)}
MACHINE_TOKEN=${token:-shiftjoin-$(random)}
HUB=$HUB
ENGINE=$ENGINE
PORT=$PORT
SOCKET=$socket
ENV
  cat > "$DIR/compose.yaml" <<'YAML'
# Made by try.sh, which overwrites it.
services:
  hub:
    image: ${HUB}
    restart: unless-stopped
    depends_on: { postgres: { condition: service_healthy } }
    environment:
      SHIFT_URL: http://localhost:${PORT}
      SHIFT_PORT: ${PORT}
      SHIFT_DATABASE_URL: postgres://shift:${DATABASE_PASSWORD}@postgres:5432/shift
      SHIFT_SECRET: ${SECRET}
      SHIFT_ENCRYPTION_KEY: ${ENCRYPTION_KEY}
      SHIFT_LOCALHOST: host.docker.internal
      SHIFT_SETUP_MACHINE_TOKEN: ${MACHINE_TOKEN}
      SHIFT_SETUP_REPOSITORY: http://localhost:4801/sample/greet.git
    ports: ["127.0.0.1:${PORT}:${PORT}"]
    extra_hosts: ["host.docker.internal:host-gateway"]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:${PORT}/readyz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 3s
      timeout: 3s
      retries: 40
    logging: &logging { driver: local, options: { max-size: 10m, max-file: "2" } }
  postgres:
    image: postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
    restart: unless-stopped
    environment: { POSTGRES_USER: shift, POSTGRES_DB: shift, POSTGRES_PASSWORD: "${DATABASE_PASSWORD}" }
    volumes: ["postgres:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD", "pg_isready", "-U", "shift"], interval: 2s, timeout: 3s, retries: 60 }
    logging: *logging
  # The machine needs a Docker client. This image has one that runs anywhere.
  docker-client:
    image: docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439
    entrypoint: ["cp", "/usr/local/bin/docker", "/client/docker"]
    volumes: ["client:/client"]
  # Shares the hub's network, so http://localhost is the hub for it as it is in the browser.
  machine:
    image: ${ENGINE}
    user: root
    init: true
    restart: unless-stopped
    network_mode: "service:hub"
    depends_on:
      hub: { condition: service_healthy, restart: true }
      docker-client: { condition: service_completed_successfully }
    security_opt: ["label=disable"]
    stop_grace_period: 60s
    environment:
      HOME: /machine
      SHIFT_URL: http://localhost:${PORT}
      SHIFT_NODE_DIR: /machine/state
      SHIFT_NODE_NAME: this-computer
      SHIFT_NODE_TOKEN: ${MACHINE_TOKEN}
      SHIFT_NODE_IMAGE: ${ENGINE}
      SHIFT_NODE_UPDATES: "false"
      SHIFT_NODE_MIN_DISK_MB: "2000"
    volumes:
      - ${SOCKET}:/var/run/docker.sock
      - client:/client:ro
      - machine:/machine
    working_dir: /machine
    entrypoint: ["sh", "-euc"]
    command:
      - |
        export PATH="$$PATH:/client"
        version=$$(curl -fsS "$$SHIFT_URL/install.sh" | sed -n "s/^VERSION='\(.*\)'$$/\1/p")
        mkdir -p "node-$$version"
        curl -fsS "$$SHIFT_URL/install/$$version.tar.gz" | tar -xz -C "node-$$version"
        node "node-$$version/node/src/sample.ts" /machine/sample 4801 &
        until curl -fsS "$$SHIFT_URL/api/v1/instance" | grep -q '"needsSetup":false'; do sleep 2; done
        exec node "node-$$version/node/src/main.ts"
    logging: *logging
volumes:
  postgres:
  client:
  machine:
YAML

  say "Getting Lictory Shift. The first time that is about 1.5 GB."
  if ! compose up --detach --wait --wait-timeout 1800 hub || ! compose up --detach; then
    compose logs --no-log-prefix --tail 20 hub >&2 || true
    fail "Shift did not start. If port $PORT is taken: SHIFT_TRY_PORT=4900 sh try.sh"
  fi
  link=http://localhost:$PORT
  if compose exec -T hub node -e "fetch('http://127.0.0.1:$PORT/api/v1/instance').then((r) => r.text()).then(console.log)" | grep -q '"needsSetup":true'; then
    made=$(compose logs hub --no-log-prefix 2>&1 | grep -o "http[^\" ]*/setup[^\" ]*" | tail -1 || true)
    link=${made:-$link}
  fi
  say ""
  say "Open $link"
  say "Then give it a model key and start the first job. A machine and a sample repository are there."
  case "$0" in
    *.sh) again="sh $0" ;;
    *) again="curl -fsSL https://github.com/chricarp/lictory-shift/releases/latest/download/try.sh | sh -s --" ;;
  esac
  say "To take it away again: $again --remove"
  if [ -t 1 ]; then
    if [ "$(uname -s)" = Darwin ]; then open "$link" || true
    elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null; then xdg-open "$link" >/dev/null 2>&1 || true; fi
  fi
}
# In brackets, so a download that broke off here runs nothing.
{ main "$@"; }
