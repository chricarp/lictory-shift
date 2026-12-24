#!/bin/sh
# Prepares and starts Lictory Shift on this machine. Run it again after every change.
set -eu
cd "$(dirname "$0")"
sh database.sh rules

usage() {
  cat <<TEXT
Usage: sh setup.sh [address] [options]
  address      Where people open Shift, such as https://shift.example.com. Needed the first time.
  --proxy      Start a proxy that gets its own certificate. Needs ports 80 and 443. Remembered.
  --no-proxy   Use your own proxy, which sends traffic to 127.0.0.1:4800.
  --tailscale  Only for your tailnet, with a certificate from Tailscale. Needs no address and no open port. Remembered.
TEXT
}
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
value() { [ ! -e .env ] || sed -n "s/^$1=//p" .env | tail -1; }
# Sets one value in .env and keeps the rest. Says so, unless it is a secret or new.
put() {
  before=$(value "$1")
  if [ "$before" = "$2" ] && [ -n "$before" ]; then return; fi
  (umask 077; { grep -v "^$1=" .env 2>/dev/null || true; echo "$1=$2"; } > .env.next)
  mv .env.next .env
  if [ -n "$before" ]; then say "$1: $before -> ${2:-none}"; changed=1; fi
}
key() { [ -n "$(value "$1")$(value "$1_FILE")" ] || put "$1" "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"; }

url= proxy= tailnet= changed=
while [ $# -gt 0 ]; do
  case "$1" in
    --proxy) proxy=proxy tailnet=off ;;
    --no-proxy) proxy=none tailnet=off ;;
    --tailscale) proxy=none tailnet=new ;;
    -h|--help) usage; exit ;;
    -*) usage >&2; exit 64 ;;
    *) [ -z "$url" ] || { usage >&2; exit 64; }; url=${1%/} ;;
  esac
  shift
done
old=$(value SHIFT_URL)

# Tailscale ends TLS on this server's name in the tailnet and hands what arrives to the hub.
served() { tailscale serve status --json 2>/dev/null | tr -d ' \t\n'; }
hub_at() { echo "http://$(value SHIFT_BIND | sed 's/^0\.0\.0\.0:/127.0.0.1:/')"; }
ours() { case "$(served)" in *":443\":{\"Handlers\":{\"/\":{\"Proxy\":\"$(hub_at)\""*) ;; *) return 1 ;; esac; }
serve() {
  if ours; then return; fi
  # What else is there belongs to somebody.
  case "$(served)" in *':443"'*|*'"443":'*)
    echo "Tailscale serves something else on port 443 of this server. See: tailscale serve status" >&2
    return 1 ;;
  esac
  timeout 60 tailscale serve --bg --https=443 "$(hub_at)" </dev/null >/dev/null
}
if [ "$tailnet" = new ]; then
  command -v tailscale >/dev/null || fail "Tailscale is missing. Install it first: https://tailscale.com/download/linux"
  state=$(tailscale status --json --peers=false 2>/dev/null | tr -d ' \t\n')
  case "$state" in *'"BackendState":"Running"'*) ;; *) fail "This server is in no tailnet. Run: tailscale up" ;; esac
  name=$(echo "$state" | sed -n 's/.*"Self":{[^}]*"DNSName":"\([^"]*[^".]\)\.*".*/\1/p')
  [ -n "$name" ] || fail "This server has no name in the tailnet. Turn on MagicDNS: https://login.tailscale.com/admin/dns"
  case "$state" in *'"CertDomains":["'*) ;; *) fail "Tailscale gives out no certificates yet. Turn on HTTPS: https://login.tailscale.com/admin/dns" ;; esac
  [ -z "$url" ] || [ "$url" = "https://$name" ] || fail "In the tailnet this server is https://$name. Leave the address out."
  url=https://$name
elif [ -z "$tailnet" ] && [ -n "$(value SHIFT_TAILSCALE)" ]; then
  [ -z "$url" ] || [ "$url" = "$old" ] || fail "Shift is on your tailnet. For another address say --proxy or --no-proxy, too."
  tailnet=on
fi
url=${url:-$old}
[ -n "$url" ] || { usage >&2; exit 64; }
[ -n "$proxy" ] || case ",$(value COMPOSE_PROFILES)," in *,proxy,*) proxy=proxy ;; esac
[ "$proxy" = proxy ] || proxy=

command -v curl >/dev/null || fail "Install curl so setup can check $url."
command -v docker >/dev/null || fail "Docker is missing. Install it first: https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || fail "The Docker Compose plugin is missing. Install it first: https://docs.docker.com/compose/install/"
docker info >/dev/null 2>&1 || fail "Docker does not answer you. Start it, or run this with sudo."

# What an address means for the hub's port: where it listens and how many proxies stand before it.
host_of() { h=${1#*://}; h=${h%%/*}; echo "${h%%:*}"; }
port_of() { p=${1#*://}; case "$p" in *:*) echo "${p##*:}" ;; *) echo 80 ;; esac; }
bind_of() {
  case "$1" in
    https://*) echo 127.0.0.1:4800 ;;
    http://localhost*|http://127.0.0.1*) echo "127.0.0.1:$(port_of "$1")" ;;
    *) echo "0.0.0.0:$(port_of "$1")" ;;
  esac
}
host=$(host_of "$url")
case "${url#*://}" in */*|*[!A-Za-z0-9.:-]*|'') fail "Use the address alone, such as https://shift.example.com." ;; esac
case "$url" in
  https://*) hops=1 ;;
  http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*) hops=0 ;;
  http://*)
    hops=0
    case "$host" in
      10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.*|*.local|*.lan|*.internal|*.home.arpa) ;;
      *.*) fail "Plain HTTP would send passwords and keys over the internet. Use https://$host, with --proxy if nothing here ends TLS yet." ;;
    esac ;;
  *) fail "Start the address with https://, or http:// on a private network." ;;
esac
if [ -n "$proxy" ]; then
  case "$url" in
    http://*) fail "The proxy is for an https address. Leave out --proxy, or say --no-proxy." ;;
    https://*:*) fail "The proxy answers on port 443. Leave the port out of the address." ;;
  esac
fi

if [ "$tailnet" = off ] && [ -n "$(value SHIFT_TAILSCALE)" ]; then
  if ours; then tailscale serve --https=443 --set-path=/ off </dev/null >/dev/null || say "Turn it off yourself: tailscale serve --https=443 off"; fi
  put SHIFT_TAILSCALE "" >/dev/null
fi
put SHIFT_URL "$url"
put SHIFT_DOMAIN "$host"
# Where the hub listens follows the address, unless somebody chose otherwise.
if [ -z "$(value SHIFT_BIND)" ] || { [ -n "$old" ] && [ "$(value SHIFT_BIND)" = "$(bind_of "$old")" ]; }; then
  put SHIFT_BIND "$(bind_of "$url")"
  put SHIFT_PROXY_HOPS "$hops"
fi
key SHIFT_SECRET
key SHIFT_ENCRYPTION_KEY
own= profiles=$proxy
if sh database.sh own; then
  own=1
  # The line for the one that came with Shift, if there was one.
  [ -z "$(value SHIFT_DATABASE_URL_FILE)" ] || case "$(value SHIFT_DATABASE_URL)" in *@postgres:5432/shift) put SHIFT_DATABASE_URL "" >/dev/null ;; esac
else
  profiles=database${proxy:+,proxy}
  key POSTGRES_PASSWORD
  put SHIFT_DATABASE_URL "postgres://shift:$(value POSTGRES_PASSWORD)@postgres:5432/shift" >/dev/null
fi
[ "$profiles" = "$(value COMPOSE_PROFILES)" ] || put COMPOSE_PROFILES "$profiles"
# These files belong to one version. An image of your own stays.
if [ -e IMAGE ]; then image=$(cat IMAGE)
else image=ghcr.io/chricarp/lictory-shift:$(sed -n 's/.*"version": "\(.*\)".*/\1/p' ../hub/package.json); fi
case "$(value SHIFT_IMAGE)" in
  ''|ghcr.io/chricarp/lictory-shift:*)
    put SHIFT_IMAGE "$image"
    case "$image" in *@*) say "Docker checks the image against the digest in this release: ${image#*@}" ;; esac ;;
  *) say "Using your own image, $(value SHIFT_IMAGE)." ;;
esac
[ -e ca.pem ] || echo "# Certificates of your own authorities, one after another. Then run setup.sh again." > ca.pem
[ -n "$old" ] || say "Wrote $(pwd)/.env. Keep its SHIFT_ENCRYPTION_KEY and SHIFT_SECRET somewhere safe: backups leave them out, and without them stored credentials are lost."
if [ -n "$old" ] && [ "$old" != "$url" ]; then
  say "Machines still use $old. Run the install command again on each: curl -fsSL $url/install.sh | sudo sh"
  say "Webhooks at your code hosts and your identity provider's redirect address need the new one too."
fi
if [ "$hops" = 0 ] && [ "$host" != localhost ] && [ "$host" != 127.0.0.1 ]; then
  say "Note: over plain HTTP anyone on this network can read passwords. GitHub and GitLab cannot call back; Shift asks them instead."
fi

bundled=
if [ -n "$own" ]; then
  say "Checking your PostgreSQL"
  state=$(sh database.sh check 2>&1) || fail "$state"
  bundled=$(docker compose --profile database ps --all --quiet postgres)
  # Otherwise everybody would find an empty Shift.
  [ "$state" != empty ] || [ -z "$bundled" ] || fail "It is empty, and Shift's data is still in the PostgreSQL here. Move it first, see 'Your own PostgreSQL' in the guide to operating Shift."
  [ "$state" != ready ] || [ -n "$(docker compose ps --quiet --status running hub)" ] || sh database.sh alone
fi

[ -n "$proxy" ] || docker compose --profile proxy rm --stop --force proxy >/dev/null 2>&1 || true
say "Starting"
# Compose starts the hub again when this changes, and it cannot see into the files.
outside=$(value SHIFT_DATABASE_URL_FILE)
put SHIFT_CA "$(cat ca.pem ${outside:+"$outside"} | cksum | tr ' ' -)" >/dev/null
if ! docker compose up --detach --wait --wait-timeout 300; then
  docker compose logs --no-log-prefix --tail 20 hub >&2 || true
  fail "Shift did not start. The lines above say why. All of it: cd $(pwd) && docker compose logs"
fi
case "$tailnet" in
  new) serve || fail "Shift runs, but Tailscale does not serve it. When the cause above is gone, run this again."
    put SHIFT_TAILSCALE on >/dev/null
    say "Everybody has to be in your tailnet, machines too. GitHub and GitLab cannot call back; Shift asks them instead." ;;
  # An update must not fail because Tailscale is away for a moment.
  on) serve || say "Warning: Tailscale does not serve Shift. Run setup.sh again when it is back." >&2 ;;
esac
if [ -n "$bundled" ]; then
  docker compose --profile database rm --stop --force postgres >/dev/null
  say "The PostgreSQL that came with Shift is off. Its data stays until you delete it: docker volume ls, docker volume rm"
fi

# Copies, not links: systemd reads them at boot, before other disks are there.
nightly() {
  [ "$(id -u)" = 0 ] && systemctl show -p Version >/dev/null 2>&1 || return 1
  unit=/etc/systemd/system/lictory-shift-backup
  tee "$unit.service" >/dev/null <<UNIT || return 1
[Unit]
Description=Back up Lictory Shift
After=docker.service

[Service]
Type=oneshot
# Without a limit, a copy that hangs once is the last backup: systemd starts no second one beside it.
TimeoutStartSec=12h
WorkingDirectory=$(pwd | sed 's/%/%%/g')
ExecStart=/bin/sh backup.sh
UNIT
  tee "$unit.timer" >/dev/null <<UNIT || return 1
[Unit]
Description=Nightly Lictory Shift backup

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload && systemctl enable --now lictory-shift-backup.timer
}
nightly || say "No nightly timer installed. Run setup with sudo on a systemd server, or have this run every night: sh $(pwd)/backup.sh"

# From here on Shift runs. A server may not reach its own public address while everybody else does.
if ! ready=$(curl -fsS --max-time 20 --retry 3 --retry-all-errors "$url/readyz") || [ "$ready" != '{"ok":true}' ]; then
  if [ -n "$proxy" ]; then check="DNS, ports 80 and 443 and docker compose logs proxy"
  elif [ -n "$(value SHIFT_TAILSCALE)" ]; then check="tailscale status and tailscale serve status"
  else check="the route to $(value SHIFT_BIND)"; fi
  say "Warning: this server does not reach $url. If other computers can open it, go on. If not, check $check." >&2
fi

instance() {
  docker compose exec -T hub node -e "fetch('http://127.0.0.1:4800/api/v1/instance').then((r) => r.text()).then(console.log)" 2>/dev/null || true
}
case "$(instance)" in
  *'"needsSetup":true'*)
    link=$(docker compose logs hub --no-log-prefix 2>&1 | grep -o "http[^\" ]*/setup[^\" ]*" | tail -1 || true)
    if [ -n "$link" ]; then say "Shift runs. Create the first owner: $url/setup${link#*/setup}"
    else say "Shift runs at $url. The link for the first owner is in its log: docker compose logs hub"; fi ;;
  *) say "Shift runs at $url" ;;
esac
