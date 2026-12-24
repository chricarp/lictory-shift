#!/bin/sh
# Starts this machine's node. A new version that does not come up in three starts is taken back.
set -eu
cd "${SHIFT_NODE_INSTALL:?}"
# Only a start of the node itself counts.
if [ $# = 0 ] && [ -e pending ]; then
  tries=$(cat tries 2>/dev/null || echo 0)
  if [ "$tries" -ge 3 ] && [ -e previous ]; then
    cp pending failed
    ln -sfn "$(readlink previous)" next
    mv -T next current
    rm -f pending tries
  else
    echo $((tries + 1)) > tries
  fi
fi
cd "$(readlink current)"
export LD_LIBRARY_PATH="$PWD/runtime${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
# Behind a company's proxy, set HTTPS_PROXY in the node's settings.
given=${no_proxy:-${NO_PROXY:-}}
NO_PROXY="localhost,127.0.0.1,::1${given:+,$given}"
export NODE_USE_ENV_PROXY=1 NO_PROXY no_proxy="$NO_PROXY"
# Git reads this one in lower case only.
if [ -n "${HTTP_PROXY:-}" ]; then export http_proxy="${http_proxy:-$HTTP_PROXY}"; fi
# A company's own authority is trusted here once the system trusts it: update-ca-certificates.
export NODE_USE_SYSTEM_CA=1
exec runtime/node node/src/main.ts "$@"
