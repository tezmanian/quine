#!/usr/bin/env bash
# Update: neuen Stand holen, bauen, neu starten, alte Images und Build-Cache aufräumen.
# Löscht nie Volumes (quine-data, quine-worker-data): kein `volume prune`, kein `system prune --volumes`.
# Setzt QUINE_BUILD_SHA (git rev-parse HEAD) beim Bauen; der Wert aus Git gewinnt vor deploy/.env.
set -euo pipefail
cd "$(dirname "$0")"
repo="$(cd .. && pwd)"

git pull

sha="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
if [[ "$sha" =~ ^[0-9a-fA-F]{40}$ ]]; then
  if [ -f .env ]; then
    env_sha="$(grep -E '^[[:space:]]*QUINE_BUILD_SHA=' .env | tail -n 1 | sed -E 's/^[^=]*=//; s/^["'"'"']//; s/["'"'"']?[[:space:]]*$//' || true)"
    if [ -n "$env_sha" ] && [ "$env_sha" != "$sha" ]; then
      echo "Warnung: QUINE_BUILD_SHA in deploy/.env weicht vom Git-Stand ab und wird ignoriert; Eintrag bitte entfernen." >&2
    fi
  fi
  export QUINE_BUILD_SHA="$sha"
else
  echo "Warnung: QUINE_BUILD_SHA nicht ermittelbar, Web-UI zeigt Stand unbekannt." >&2
fi

docker compose build
docker compose up -d
docker builder prune -f --filter until=48h
docker image prune -f
