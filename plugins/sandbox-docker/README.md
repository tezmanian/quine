# @quine/plugin-sandbox-docker

Ein Docker-Container je Lauf mit eigenem Klon des Repos und Egress-Proxy mit Host-Allowlist. Ablauf und Sicherheitsmaßnahmen: `ARCHITECTURE.md`, Abschnitt Container.

## Image

`image/Dockerfile` (Basis `node:22-bookworm-slim` per Digest): Node, Git, Claude Code, Codex und `pnpm`. pnpm wird beim Bauen per corepack in der Version aus `packageManager` der Wurzel-`package.json` vorbereitet (`ARG PNPM_VERSION`, `COREPACK_HOME=/opt/corepack`), damit `pnpm` im Container ohne Netz-Download läuft, auch mit schreibgeschütztem Dateisystem. Der Test `test/image.test.ts` prüft, dass beide Versionen übereinstimmen.

Bauen: `pnpm --filter @quine/plugin-sandbox-docker image:build` (oder automatisch beim ersten `create`, `autoBuildImage`).

## Standardgrenzen

| Option | Standard |
| --- | --- |
| `memory` | `8g` |
| `cpus` | `4` |
| `pidsLimit` | `4096` |

Auf kleinen Hosts können diese Werte Docker-Fehler auslösen; dann in der Plugin-Konfiguration senken.

`cpus` wird beim Start eines Containers auf die Zahl der CPUs begrenzt, die Docker meldet (`docker info`). Docker lehnt größere Werte sonst ab, etwa auf kleinen Rechnern, bei knapper Einstellung von Docker Desktop oder auf CI-Runnern mit 2 CPUs.
