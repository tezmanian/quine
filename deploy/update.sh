#!/usr/bin/env bash
# Update: neuen Stand holen, bauen, neu starten, alte Images und Build-Cache aufräumen.
# Löscht nie Volumes (quine-data, quine-worker-data): kein `volume prune`, kein `system prune --volumes`.
set -euo pipefail
cd "$(dirname "$0")"

git pull
docker compose build
docker compose up -d
docker builder prune -f --filter until=48h
docker image prune -f
