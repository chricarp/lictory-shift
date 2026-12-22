# syntax=docker/dockerfile:1
# The machine an agent works on: T3 Code, the agents and common build tools. `build.ts` makes the
# context. Add what your repositories need in an image of your own, FROM this one.
FROM node:26.14-trixie AS packages
WORKDIR /opt/engine
RUN npm install --global pnpm@12.26.0
COPY package.json pnpm-workspace.yaml ./
COPY patches patches
RUN pnpm install --prod --no-frozen-lockfile && rm -rf patches pnpm-lock.yaml

FROM node:26.14-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git git-lfs jq less libsecret-1-0 patch procps python3 python3-pip python3-venv ripgrep unzip xz-utils \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --no-audit --no-fund pnpm@12.26.0 && npm cache clean --force
# One layer each, so a new version of one agent moves only that. Empty leaves an agent out.
ARG CLAUDE=2.1.354
RUN [ -z "$CLAUDE" ] || npm install --global --no-audit --no-fund "@anthropic-ai/claude-code@$CLAUDE" && npm cache clean --force
ARG CODEX=0.179.0
RUN [ -z "$CODEX" ] || npm install --global --no-audit --no-fund "@openai/codex@$CODEX" && npm cache clean --force
ARG COPILOT=1.0.129
RUN [ -z "$COPILOT" ] || npm install --global --no-audit --no-fund "@github/copilot@$COPILOT" && npm cache clean --force
ARG OPENCODE=1.19.6
RUN [ -z "$OPENCODE" ] || npm install --global --no-audit --no-fund "opencode-ai@$OPENCODE" && npm cache clean --force
ARG PI=1.11.0
RUN [ -z "$PI" ] || npm install --global --no-audit --no-fund "@earendil-works/pi-coding-agent@$PI" && npm cache clean --force
# These two come only through their vendors' installers, which take no version we could pin. Kiro alone adds about 1 GB.
ARG ANTIGRAVITY=
RUN [ -z "$ANTIGRAVITY" ] || curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
ARG KIRO=
RUN [ -z "$KIRO" ] || { curl -fsSL https://cli.kiro.dev/install | bash && mv /root/.local/bin/kiro-cli* /usr/local/bin/; }

COPY --from=packages /opt/engine /opt/engine
COPY apps /opt/engine/apps
COPY LICENSE /opt/engine/LICENSE
# The attempt's volume starts as a copy of this folder, with its owner. Nothing else is writable.
RUN useradd --uid 10001 --user-group --no-create-home --home-dir /shift/home shift \
  && install --directory --owner=shift --group=shift --mode=0700 /shift
USER shift
WORKDIR /shift
ENV HOME=/shift/home
