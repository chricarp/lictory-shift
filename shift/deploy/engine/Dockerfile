# syntax=docker/dockerfile:1
# The machine an agent works on: T3 Code, the agents and common build tools. `build.ts` makes the
# context. A project adds what it needs in an image of its own: FROM this one, or any other, which
# then gets /opt/shift beside its own files.
FROM node:26.14-bookworm@sha256:9f86aa4ebc43c4d83c6c53ed61ec5b969a5204c6c59af9ff36a1d566b9b6218f AS packages
WORKDIR /opt/shift/engine
RUN npm install --global pnpm@12.26.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches patches
RUN pnpm install --prod --frozen-lockfile && rm -rf patches pnpm-lock.yaml

# Node with the two libraries that not every image has, from a system as old as the ones it shall run on.
FROM ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS node
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 libstdc++6 patchelf
COPY --from=packages /usr/local/bin/node /opt/shift/bin/node
COPY --from=packages /usr/local/lib/node_modules/npm /opt/shift/lib/node_modules/npm
RUN mkdir /opt/shift/lib/native \
  && cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /usr/lib/*-linux-gnu/libstdc++.so.6 /usr/lib/*-linux-gnu/libgcc_s.so.1 /opt/shift/lib/native/ \
  && patchelf --set-rpath '$ORIGIN/../lib/native' /opt/shift/bin/node \
  && ln -s ../lib/node_modules/npm/bin/npm-cli.js /opt/shift/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /opt/shift/bin/npx

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl file gettext-base git git-lfs jq less libsecret-1-0 openssh-client patch procps python3 python3-pip python3-venv ripgrep sqlite3 unzip wget xz-utils zip \
  && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uv /uvx /usr/local/bin/
COPY --from=node /opt/shift /opt/shift
# What the programs below depend on is taken as it was on this day. Move it with their versions.
ARG npm_config_before=2026-12-23
# Installs a program below /opt/shift. It starts with the Node there, whatever Node an image has.
COPY --chmod=0755 <<'INSTALL' /usr/local/sbin/shift-install
#!/bin/sh
set -eu
npm install --global --prefix /opt/shift --no-audit --no-fund "$1"
npm cache clean --force
for command in /opt/shift/bin/*; do
  name=${command##*/}
  program=$(readlink -f "$command")
  if [ -L "$command" ] && head -c 100 "$program" | head -n 1 | grep -aq '^#!.*node'; then
    rm "$command"
    printf '#!/bin/sh\nexec /opt/shift/bin/node %s "$@"\n' "$program" > "$command"
    chmod 0755 "$command"
  fi
  ln -sf "$command" "/usr/local/bin/$name"
done
INSTALL
RUN ln -s /opt/shift/bin/* /usr/local/bin/ && shift-install pnpm@12.26.0
# For Yarn, in the version a repository names. pnpm finds that by itself.
RUN npm install --prefix /usr/local/lib/corepack --no-audit --no-fund corepack@0.37.0 && npm cache clean --force \
  && for name in corepack yarn; do ln -s "/usr/local/lib/corepack/node_modules/corepack/dist/$name.js" "/usr/local/bin/$name"; done
# One layer each, so a new version of one agent moves only that. Empty leaves an agent out.
ARG CLAUDE=2.1.354
RUN [ -z "$CLAUDE" ] || shift-install "@anthropic-ai/claude-code@$CLAUDE"
ARG CODEX=0.179.0
RUN [ -z "$CODEX" ] || shift-install "@openai/codex@$CODEX"
ARG COPILOT=1.0.129
RUN [ -z "$COPILOT" ] || shift-install "@github/copilot@$COPILOT"
ARG OPENCODE=2.6.7
RUN [ -z "$OPENCODE" ] || shift-install "@opencode/cli@$OPENCODE"
ARG PI=1.11.0
RUN [ -z "$PI" ] || shift-install "@earendil-works/pi-coding-agent@$PI"
# These two come only through their vendors' installers, which take no version we could pin. Kiro alone adds about 1 GB.
ARG ANTIGRAVITY=
RUN [ -z "$ANTIGRAVITY" ] || curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
ARG KIRO=
RUN [ -z "$KIRO" ] || { curl -fsSL https://cli.kiro.dev/install | bash && mv /root/.local/bin/kiro-cli* /usr/local/bin/; }

COPY --from=packages /opt/shift/engine /opt/shift/engine
COPY apps /opt/shift/engine/apps
COPY LICENSE /opt/shift/engine/LICENSE
RUN ln -s /opt/shift/engine /opt/engine
# The attempt's volume starts as a copy of this folder, with its owner. Nothing else is writable.
RUN useradd --uid 10001 --user-group --no-create-home --home-dir /shift/home shift \
  && install --directory --owner=shift --group=shift --mode=0700 /shift
USER shift
WORKDIR /shift
ENV HOME=/shift/home COREPACK_ENABLE_DOWNLOAD_PROMPT=0
