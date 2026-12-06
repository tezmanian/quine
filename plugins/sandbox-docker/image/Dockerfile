# Standard-Image der Quine-Sandbox: Node, Git und die Agent-CLIs.
# Wird auch für den Egress-Proxy benutzt (nur Node und /opt/quine/egress-proxy.mjs).
#
# Bauen:  docker build -t quine-sandbox:latest plugins/sandbox-docker/image
#   oder: pnpm --filter @quine/plugin-sandbox-docker image:build
# Das Plugin baut es beim ersten `create` selbst, wenn es fehlt (autoBuildImage).
#
# Versionen der CLIs lassen sich festlegen:
#   docker build --build-arg CLAUDE_CODE_VERSION=<x.y.z> --build-arg CODEX_VERSION=<x.y.z> …
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest

# git für den Klon im Container, ca-certificates für HTTPS. `timeout` (coreutils) ist schon da und beendet
# Befehle bei exec mit Zeitlimit.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Agent-CLIs (offizielle Pakete der Anbieter).
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force

# Das Basis-Image hat den Benutzer "node" (uid 1000); er heißt hier "agent" und hat sein Home unter /home/agent.
RUN usermod --login agent --home /home/agent --move-home node \
 && groupmod --new-name agent node \
 && mkdir -p /workspace /opt/quine \
 && chown agent:agent /workspace

COPY egress-proxy.mjs /opt/quine/egress-proxy.mjs

# Node soll die Proxy-Variablen der Umgebung selbst beachten (fetch); git und npm tun das ohnehin.
ENV HOME=/home/agent \
    NODE_USE_ENV_PROXY=1 \
    GIT_TERMINAL_PROMPT=0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

USER agent
WORKDIR /workspace
CMD ["sleep", "infinity"]
