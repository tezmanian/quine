# Standard-Image der Quine-Sandbox: Node, Git, die Agent-CLIs und Chromium für Playwright (e2e-Tests des Agents).
# Wird auch für den Egress-Proxy benutzt (nur Node und /opt/quine/egress-proxy.mjs).
#
# Bauen:  docker build -t quine-sandbox:latest plugins/sandbox-docker/image
#   oder: pnpm --filter @quine/plugin-sandbox-docker image:build
# Das Plugin baut es beim ersten `create` selbst, wenn es fehlt (autoBuildImage).
#
# Andere Versionen der CLIs zum Ausprobieren:
#   docker build --build-arg CLAUDE_CODE_VERSION=<x.y.z> --build-arg CODEX_VERSION=<x.y.z> …
# Basis-Image per Digest festgelegt (Index aller Plattformen von node:22-bookworm-slim, abgefragt am 2026-12-06).
# Aktualisiert wird bewusst per Pull Request: Digest neu abfragen (Docker-Hub-Registry, Manifest von
# library/node:22-bookworm-slim) und hier und im README eintragen.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# Feste Versionen der Agent-CLIs (Entscheidung 0008, Punkt 5); Aktualisierung bewusst per Pull Request.
ARG CLAUDE_CODE_VERSION=2.1.330
ARG CODEX_VERSION=0.174.0
# pnpm fest eingebaut; muss der Version in `packageManager` der Wurzel-package.json entsprechen (image.test.ts prüft das).
ARG PNPM_VERSION=9.15.0
# Playwright fest; muss der Version von @playwright/test in pnpm-lock.yaml entsprechen (image.test.ts prüft das), sonst passt die
# Browser-Revision nicht und Chromium startet nicht. Bei einem Update von @playwright/test hier mitziehen und IMAGE_VERSION erhöhen.
ARG PLAYWRIGHT_VERSION=1.65.2
# Stand des Images (Label unten). Zählt der Worker/das Plugin hoch (IMAGE_REVISION in src/provider.ts), gilt ein älteres Image als veraltet.
ARG IMAGE_VERSION=2

# git für den Klon im Container, ca-certificates für HTTPS. `timeout` (coreutils) ist schon da und beendet
# Befehle bei exec mit Zeitlimit.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Agent-CLIs (offizielle Pakete der Anbieter).
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force

# pnpm über corepack beim Bauen (mit Netz) holen und aktivieren. COREPACK_HOME liegt außerhalb von HOME und ist für
# alle lesbar, damit `pnpm` im Container (readOnlyRootfs, anderes HOME, UID des Workers, kein Netz) nichts nachladen muss.
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable \
 && corepack prepare pnpm@${PNPM_VERSION} --activate \
 && chmod -R a+rX /opt/corepack

# Chromium für Playwright: Browser und apt-Abhängigkeiten (--with-deps) beim Bauen, nicht zur Laufzeit. Der Pfad liegt außerhalb von HOME und
# ist für alle lesbar, damit der Browser im Container (readOnlyRootfs, anderes HOME, UID des Workers, kein Netz) nichts nachladen muss.
# Kein --no-sandbox: Chromium startet mit seiner eigenen Sandbox, soweit der Container es erlaubt (Begründung/Ausnahmen: Projekt-Config des Repos).
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}
RUN npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
 && playwright install chromium --with-deps \
 && chmod -R a+rX /opt/playwright \
 && rm -rf /var/lib/apt/lists/* \
 && npm cache clean --force

# Das Basis-Image hat den Benutzer "node" (uid 1000); er heißt hier "agent" und hat sein Home unter /home/agent.
RUN usermod --login agent --home /home/agent --move-home node \
 && groupmod --new-name agent node \
 && mkdir -p /workspace /opt/quine \
 && chown agent:agent /workspace

COPY egress-proxy.mjs /opt/quine/egress-proxy.mjs
COPY selftest.sh /opt/quine/selftest.sh

LABEL quine.image.version="${IMAGE_VERSION}"

# Node soll die Proxy-Variablen der Umgebung selbst beachten (fetch); git und npm tun das ohnehin.
ENV HOME=/home/agent \
    NODE_USE_ENV_PROXY=1 \
    GIT_TERMINAL_PROMPT=0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

USER agent
WORKDIR /workspace
CMD ["sleep", "infinity"]
