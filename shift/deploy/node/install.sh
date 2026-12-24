#!/bin/sh
# Adds this machine to Lictory Shift, or updates or removes it. The hub fills in the four values below.
#
#   curl -fsSL https://shift.example.com/install.sh | sudo sh
#   curl -fsSL https://shift.example.com/install.sh | sudo sh -s -- <token> [options]
#
# Without a token it asks for one, which keeps the token out of the shell's history and the process list.
set -eu
HUB=@
VERSION=@
SHA256=@
IMAGE=@

# All of it is this machine's alone. A hub on the same server has /opt/lictory-shift and /etc/lictory-shift.
UNIT=lictory-shift-node
HOME_DIR=/var/lib/$UNIT
CONFIG_DIR=/etc/$UNIT
PROGRAM_DIR=/opt/$UNIT
UNIT_FILE=/etc/systemd/system/$UNIT.service
COMMAND=/usr/local/bin/$UNIT
SERVICE_USER=lictory-shift

usage() {
  cat <<TEXT
Usage: install.sh [token] [options]
  --token-file <file>     Read the token from a file.
  --name <name>           Name in Shift when it joins. Default: this machine's name.
  --image <image>         Engine image of your own. Default: $IMAGE
  --rootless-user <user>  Use this user's rootless Docker and run as that user.
  --no-updates            Stay on this version when the hub gets a newer one.
  --uninstall             Give running jobs back and remove the node from this machine.
Run it again at any time to update or repair the node.
TEXT
}
say() { echo "$*"; }
fail() { echo "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is missing. Install it and run this again."; }

# Sets one value in the node's settings and keeps the rest.
setting() {
  touch "$CONFIG_DIR/node.env"
  grep -v "^$1=" "$CONFIG_DIR/node.env" > "$CONFIG_DIR/node.env.next" || true
  echo "$1=\"$2\"" >> "$CONFIG_DIR/node.env.next"
  mv "$CONFIG_DIR/node.env.next" "$CONFIG_DIR/node.env"
}
plain() {
  case "$2" in
    ''|*[!A-Za-z0-9\ ._:/@-]*) fail "$1 may hold letters, digits, spaces and . _ : / @ - only." ;;
  esac
}
state_of() { [ -e "$HOME_DIR/state/node.json" ]; }
dock() { DOCKER_HOST="unix://$socket" docker "$@"; }

# What a node that was killed left in Docker. Its name comes from a file the service can write, so only
# letters count, and only what carries it as a node's label goes.
clear_docker() {
  [ -f "$HOME_DIR/state/node.json" ] && [ -n "$socket" ] && command -v docker >/dev/null 2>&1 || return 0
  node=$(timeout 5 sed -n 's/.*"nodeId":"\([A-Za-z0-9_-]\{1,64\}\)".*/\1/p' "$HOME_DIR/state/node.json") || return 0
  [ -n "$node" ] || return 0
  label=label=sh.lictory.shift.node=$node
  for id in $(dock ps --all --quiet --filter "$label"); do dock rm --force --volumes "$id"; done >/dev/null
  for id in $(dock volume ls --quiet --filter "$label"); do dock volume rm "$id"; done >/dev/null
  for id in $(dock network ls --quiet --filter "$label"); do dock network rm "$id"; done >/dev/null
  for id in $(dock volume ls --quiet --filter "label=sh.lictory.shift.holder=$node"); do dock volume rm "$id"; done >/dev/null
  # Images made for projects, and the shared tools. What another node uses, Docker keeps.
  for id in $(dock image ls --quiet --filter "$label"); do dock image rm --force "$id" 2>/dev/null || true; done >/dev/null
  for id in $(dock volume ls --quiet --filter name=^lictory-shift-tools-); do dock volume rm "$id" 2>/dev/null || true; done >/dev/null
}

uninstall() {
  [ -e "$UNIT_FILE" ] || [ -d "$HOME_DIR" ] || fail "There is no node on this machine."
  socket=
  if [ -e "$UNIT_FILE" ]; then
    socket=$(sed -n 's/^Environment=.* DOCKER_HOST=unix:\/\/\([^ ]*\) .*/\1/p' "$UNIT_FILE")
    say "Saving running jobs and giving them back. This may take up to three minutes."
    systemctl disable --now "$UNIT" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl daemon-reload
  fi
  clear_docker || say "Docker did not answer. Volumes named lictory-shift-… may be left in it."
  rm -rf "$HOME_DIR" "$CONFIG_DIR" "$PROGRAM_DIR"
  rm -f "$COMMAND"
  # Only the user this script made.
  if [ "$(getent passwd "$SERVICE_USER" | cut -d: -f6)" = "$HOME_DIR" ]; then userdel "$SERVICE_USER"; fi
  say "Removed. Remove it under Machines too: $HUB"
  say "Docker and the engine image are still here."
}

main() {
  token= token_file= name= image= rootless= updates= remove=
  while [ $# -gt 0 ]; do
    case "$1" in
      --token-file|--name|--image|--rootless-user) [ $# -gt 1 ] || fail "$1 needs a value." ;;
    esac
    case "$1" in
      --token-file) token_file=$2; shift ;;
      --name) name=$2; shift ;;
      --image) image=$2; shift ;;
      --rootless-user) rootless=$2; shift ;;
      --no-updates) updates=false ;;
      --uninstall) remove=1 ;;
      -h|--help) usage; return ;;
      -*) usage >&2; exit 64 ;;
      *) [ -z "$token" ] || { usage >&2; exit 64; }; token=$1 ;;
    esac
    shift
  done

  [ "$(id -u)" = 0 ] || fail "Run this as root: … | sudo sh"
  [ -d /run/systemd/system ] || fail "This needs Linux with systemd. To try Shift on this one, use try.sh."
  umask 022
  if [ -n "$remove" ]; then uninstall; return; fi
  if [ -n "$name" ]; then plain --name "$name"; fi
  if [ -n "$image" ]; then plain --image "$image"; fi

  # A second start without the token on its command line. Under sudo, sudo's own line stays until the end.
  if [ -n "$token" ]; then
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
    trap 'exit 130' INT TERM
    (umask 077; printf %s "$token" > "$scratch/token")
    curl -fsSL "$HUB/install.sh" -o "$scratch/install.sh" || fail "The hub does not answer: $HUB"
    set -- --token-file "$scratch/token"
    [ -z "$name" ] || set -- "$@" --name "$name"
    [ -z "$image" ] || set -- "$@" --image "$image"
    [ -z "$rootless" ] || set -- "$@" --rootless-user "$rootless"
    [ -z "$updates" ] || set -- "$@" --no-updates
    SHIFT_INSTALL_SCRATCH=$scratch exec sh "$scratch/install.sh" "$@"
  fi
  work=$(mktemp -d)
  container=
  trap 'rm -rf "$work" "${SHIFT_INSTALL_SCRATCH:-$work}"; [ -z "$container" ] || dock rm -f "$container" >/dev/null 2>&1 || true' EXIT
  trap 'exit 130' INT TERM

  for tool in curl git tar gzip sha256sum setpriv flock; do need "$tool"; done
  command -v docker >/dev/null 2>&1 || fail "Docker is missing. Install it first: https://docs.docker.com/engine/install/"

  # Who runs the node, and which Docker it uses.
  if [ -z "$rootless" ] && [ -e "$UNIT_FILE" ]; then
    rootless=$(sed -n 's/^# Rootless Docker of //p' "$UNIT_FILE")
  fi
  if [ -n "$rootless" ]; then
    user=$rootless
    uid=$(id -u "$user") || fail "There is no user $user."
    [ "$uid" != 0 ] || fail "Root's Docker is not rootless. Name an unprivileged user."
    socket=/run/user/$uid/docker.sock
    loginctl enable-linger "$user"
    # Its services start a moment after they are allowed to stay.
    i=0
    until [ -S "$socket" ] || [ $i -ge 20 ]; do i=$((i + 1)); sleep 0.5; done
    [ -S "$socket" ] || fail "$user has no rootless Docker at $socket. Set it up: https://docs.docker.com/engine/security/rootless/"
    group=$(id -gn "$user")
    # By number: systemd would read some names of a company's directory as something else.
    runs_as=$uid runs_in=$(id -g "$user")
    protect_home=read-only
    after="user@$uid.service"
    access=
  else
    user=$SERVICE_USER
    socket=/var/run/docker.sock
    [ -S "$socket" ] || fail "Docker does not run: there is no $socket. Start it: systemctl start docker"
    docker_group=$(stat -Lc %G "$socket")
    [ "$docker_group" != root ] || fail "Only root can use this Docker. Create the group docker, restart Docker and run this again."
    runs_as=$user runs_in=$user
    protect_home=yes
    after=docker.service
    access="SupplementaryGroups=$docker_group"
  fi
  dock version >/dev/null 2>&1 || fail "Docker does not answer at $socket."

  # The token, unless this machine is a node already.
  if [ -n "$token_file" ]; then
    [ -r "$token_file" ] || fail "Cannot read $token_file."
    (umask 077; cat "$token_file" > "$work/token")
  elif ! state_of; then
    # Asked for on the terminal, because standard input is this script.
    if ! (: </dev/tty) 2>/dev/null; then fail "Add a machine in Shift and give its token: … | sudo sh -s -- <token>"; fi
    printf 'Token of the new machine (Machines, Add): ' >/dev/tty
    trap 'stty echo </dev/tty; echo >/dev/tty; exit 130' INT TERM
    stty -echo </dev/tty; IFS= read -r token </dev/tty; stty echo </dev/tty; echo >/dev/tty
    trap 'exit 130' INT TERM
    [ -n "$token" ] || fail "No token given."
    (umask 077; printf %s "$token" > "$work/token")
  fi

  say "Getting node $VERSION"
  curl -fsSL "$HUB/install/$VERSION.tar.gz" -o "$work/node.tar.gz" || fail "The hub changed its version meanwhile, or does not answer. Run this again."
  echo "$SHA256  $work/node.tar.gz" | sha256sum -c - >/dev/null 2>&1 || fail "The download is damaged. Run this again."

  if [ -z "$image" ] && [ -e "$CONFIG_DIR/node.env" ]; then
    image=$(sed -n 's/^SHIFT_NODE_IMAGE="\(.*\)"$/\1/p' "$CONFIG_DIR/node.env")
  fi
  engine=${image:-$IMAGE}
  if ! dock image inspect "$engine" >/dev/null 2>&1; then
    say "Pulling $engine. It is about 1 GB."
    dock pull "$engine" || fail "Cannot get the engine image $engine. Build or load it first, or name one with --image."
  fi

  if [ "$user" = "$SERVICE_USER" ] && ! id "$user" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$HOME_DIR" --no-create-home --shell /usr/sbin/nologin "$user"
  fi
  [ -n "${group:-}" ] || group=$(id -gn "$user")
  install -d -m 0750 -o root -g "$group" "$CONFIG_DIR"
  install -d -m 0755 "$PROGRAM_DIR"
  if [ -e "$HOME_DIR" ] && [ "$(stat -c %u "$HOME_DIR")" != "$(id -u "$user")" ]; then
    fail "The node on this machine runs as another user. Remove it first: … | sudo sh -s -- --uninstall"
  fi
  install -d -m 0700 -o "$user" -g "$group" "$HOME_DIR"

  # What the service can write, root only writes as the service's user: a link there must not lead root astray.
  as() { setpriv --reuid "$(id -u "$user")" --regid "$(id -g "$user")" --clear-groups --no-new-privs env -i PATH="$PATH" "$@"; }
  as sh -c 'umask 077; mkdir -p "$1/versions" "$1/state"' sh "$HOME_DIR"
  chmod 0755 "$work"
  if [ "$(readlink "$HOME_DIR/current" 2>/dev/null || true)" != "versions/$VERSION" ] || ! as LD_LIBRARY_PATH="$HOME_DIR/current/runtime" "$HOME_DIR/current/runtime/node" --version >/dev/null 2>&1; then
    mkdir "$work/new" "$work/new/runtime"
    tar -xzf "$work/node.tar.gz" -C "$work/new" --no-same-owner
    # Node comes out of the engine image, so machine and jobs use the same one and nothing else is fetched.
    container=$(dock create "$engine" true)
    dock cp -L "$container:/usr/local/bin/node" "$work/new/runtime/node" >/dev/null
    for path in "/usr/lib/$(uname -m)-linux-gnu/libatomic.so.1"; do
      dock cp -L "$container:$path" "$work/new/runtime/libatomic.so.1" >/dev/null 2>&1 || true
    done
    dock rm -f "$container" >/dev/null; container=
    chmod -R a+rX "$work/new"
    fresh=$HOME_DIR/versions/$VERSION.new
    tar -C "$work/new" -cf - . | as sh -c 'umask 077; rm -rf "$1"; mkdir "$1"; tar -xf - -C "$1"' sh "$fresh"
    # Tried where it will run: many systems do not let programs start from /tmp.
    as LD_LIBRARY_PATH="$fresh/runtime" "$fresh/runtime/node" "$fresh/node/src/main.ts" --version >/dev/null ||
      fail "The node does not start on this system. It needs a current glibc and an image made from the engine image."
    as sh -c '
      set -eu; cd "$1"; rm -rf "versions/$2"; mv "versions/$2.new" "versions/$2"
      if [ -L current ] && [ "$(readlink current)" != "versions/$2" ]; then ln -sfn "$(readlink current)" next; mv -T next previous; fi
      ln -sfn "versions/$2" next; mv -T next current' sh "$HOME_DIR" "$VERSION"
    changed=1
  fi
  as sh -c 'cd "$1"; rm -f failed pending tries' sh "$HOME_DIR"

  before=$(cat "$UNIT_FILE" "$CONFIG_DIR/node.env" "$PROGRAM_DIR/launch.sh" 2>/dev/null | sha256sum)
  tar -xzOf "$work/node.tar.gz" ./launch.sh > "$work/launch.sh"
  install -m 0755 "$work/launch.sh" "$PROGRAM_DIR/launch.sh"
  setting SHIFT_URL "$HUB"
  if [ -n "$name" ]; then setting SHIFT_NODE_NAME "$name"; fi
  if [ -n "$image" ]; then setting SHIFT_NODE_IMAGE "$image"; fi
  if [ -n "$updates" ]; then setting SHIFT_NODE_UPDATES false; fi
  chown "root:$group" "$CONFIG_DIR/node.env"; chmod 0640 "$CONFIG_DIR/node.env"
  if [ -e "$work/token" ]; then
    as sh -c 'umask 077; cat > "$1"' sh "$HOME_DIR/join-token" < "$work/token"
    changed=1
  fi
  cat > "$UNIT_FILE" <<UNIT
# Made by $HUB/install.sh, which overwrites it. Settings are in $CONFIG_DIR/node.env.
${rootless:+# Rootless Docker of $rootless}
[Unit]
Description=Lictory Shift node
After=network-online.target $after
Wants=network-online.target $after
StartLimitIntervalSec=0

[Service]
User=$runs_as
Group=$runs_in
$access
Environment=HOME=$HOME_DIR DOCKER_HOST=unix://$socket SHIFT_NODE_INSTALL=$HOME_DIR SHIFT_NODE_DIR=$HOME_DIR/state SHIFT_NODE_TOKEN_FILE=$HOME_DIR/join-token
EnvironmentFile=$CONFIG_DIR/node.env
ExecStart=$PROGRAM_DIR/launch.sh
Restart=always
RestartSec=5
# Older versions of systemd do not know these two and go on every five seconds.
RestartSteps=5
RestartMaxDelaySec=60
# When memory runs out, the jobs go first.
OOMScoreAdjust=-500
# Stopping saves every running job and gives it back. Only the node hears the signal: it still needs its Docker clients.
KillMode=mixed
TimeoutStopSec=180
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ReadWritePaths=$HOME_DIR
ProtectHome=$protect_home
PrivateTmp=yes
PrivateDevices=yes
ProtectClock=yes
ProtectControlGroups=yes
ProtectHostname=yes
ProtectKernelLogs=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
UNIT
  # As the service itself runs, with a terminal.
  cat > "$COMMAND" <<SCRIPT
#!/bin/sh
# Made by $HUB/install.sh, which overwrites it.
[ "\$1" = sign-in ] || { echo "Usage: sudo $UNIT sign-in <plan>" >&2; exit 64; }
[ "\$(id -u)" = 0 ] || { echo "Run this as root: sudo $UNIT \$*" >&2; exit 1; }
exec systemd-run --quiet --pty --wait --collect --uid=$runs_as --gid=$runs_in ${access:+--property=$access} \\
  --property=EnvironmentFile=$CONFIG_DIR/node.env --property=NoNewPrivileges=yes --property=UMask=0077 \\
  --setenv=HOME=$HOME_DIR --setenv=DOCKER_HOST=unix://$socket --setenv=SHIFT_NODE_INSTALL=$HOME_DIR --setenv=SHIFT_NODE_DIR=$HOME_DIR/state \\
  $PROGRAM_DIR/launch.sh "\$@"
SCRIPT
  chmod 0755 "$COMMAND"
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  after_all=$(cat "$UNIT_FILE" "$CONFIG_DIR/node.env" "$PROGRAM_DIR/launch.sh" | sha256sum)
  if [ -n "${changed:-}" ] || [ "$before" != "$after_all" ] || ! systemctl is-active --quiet "$UNIT"; then
    say "Starting"
    as rm -f "$HOME_DIR/ready"
    systemctl restart "$UNIT"
    i=0
    until [ -e "$HOME_DIR/ready" ]; do
      i=$((i + 1))
      if [ $i -gt 90 ] || { [ "$(systemctl show -p NRestarts --value "$UNIT")" -gt 0 ] && ! systemctl is-active --quiet "$UNIT"; }; then
        journalctl -u "$UNIT" -n 5 -o cat --no-pager >&2 || true
        fail "The node did not join. The lines above say why; run this again when it is fixed."
      fi
      sleep 1
    done
  fi
  say "This machine works for $HUB. Jobs: journalctl -u $UNIT -f. Settings: $CONFIG_DIR/node.env"
  if [ -z "$rootless" ]; then
    say "Note: the node uses this machine's Docker, and whoever controls that is root here. Keep nothing else"
    say "on this machine, or give the node a user with rootless Docker: --rootless-user <user>"
  fi
}
# In brackets, so a download that broke off here runs nothing.
{ main "$@"; }
