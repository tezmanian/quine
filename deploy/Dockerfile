# Ein Image für Server, Web und Worker (Entscheidung 0017, Punkt 1). Der Dienst wird in docker-compose.yml per `command` gewählt.
# Bauen aus dem Hauptverzeichnis: docker build -f deploy/Dockerfile -t quine:local .

# Herkunft der Basis-Images. Standard ist Docker Hub. Die CI setzt einen Spiegel (mirror.gcr.io/library), damit Störungen oder
# Limits von Docker Hub den Build nicht rot machen. Ohne `# syntax=`-Zeile nutzt BuildKit den eingebauten Dockerfile-Frontend
# (Docker Engine ab 23.0 kann damit Cache-Mounts); so muss für den Build kein Frontend-Image von Docker Hub geladen werden.
ARG IMAGE_REGISTRY=docker.io/library

# ---- Stufe 1: bauen -------------------------------------------------------------------------------------------------
FROM ${IMAGE_REGISTRY}/node:24-slim AS build
# Werkzeuge für better-sqlite3, falls für diese Plattform kein fertiges Binary passt (nur in dieser Stufe)
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# pnpm in der Version aus "packageManager" der package.json
RUN corepack enable
WORKDIR /repo
COPY . .
# Cache-Mount für den pnpm-Store: wiederholte Builds laden nichts neu, der Store landet in keiner Image-Schicht
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile \
 && pnpm -r build
# Nur Produktionsabhängigkeiten behalten: node_modules neu aufbauen ohne Dev-Abhängigkeiten (dist/ und .next bleiben)
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules plugins/*/node_modules \
 && pnpm install --frozen-lockfile --prod

# ---- Stufe 2: Laufzeit ----------------------------------------------------------------------------------------------
# Nur für die Docker-CLI (siehe unten)
FROM ${IMAGE_REGISTRY}/docker:27-cli AS docker-cli

FROM ${IMAGE_REGISTRY}/node:24-slim AS runtime
# git: Klon und Push des Workers auf dem Host
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
# Docker-CLI (nur der Client) für den Docker-Socket des Hosts; nur der Worker benutzt ihn
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
ENV NODE_ENV=production \
    QUINE_DATA_DIR=/data
WORKDIR /repo
COPY --from=build --chown=node:node /repo /repo
# Build-Commit für den Hinweis auf neue Version (die .git wird gleich gelöscht): deploy/update.sh setzt ihn automatisch; ohne das Skript: QUINE_BUILD_SHA=$(git rev-parse HEAD) docker compose build.
# Bewusst nach den teuren Schichten; leer = Stand unbekannt (kein falscher Vergleich).
ARG QUINE_BUILD_SHA=""
ENV QUINE_BUILD_SHA=${QUINE_BUILD_SHA}
RUN rm -rf /repo/.git /repo/apps/web/e2e /repo/apps/web/.next/cache \
 && mkdir -p /data /worker-data \
 && chown node:node /data /worker-data
# läuft nicht als root (UID 1000); der Worker bekommt die Gruppe des Docker-Sockets per group_add
USER node
EXPOSE 3000 3001
CMD ["node", "apps/server/dist/main.js"]
