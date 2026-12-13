# @quine/plugin-sandbox-docker

Ein Docker-Container je Lauf mit eigenem Klon des Repos und Egress-Proxy mit Host-Allowlist. Ablauf und Sicherheitsmaßnahmen: `ARCHITECTURE.md`, Abschnitt Container.

## Image

`image/Dockerfile` (Basis `node:22-bookworm-slim` per Digest): Node, Git, Claude Code, Codex und `pnpm`. pnpm wird beim Bauen per corepack in der Version aus `packageManager` der Wurzel-`package.json` vorbereitet (`ARG PNPM_VERSION`, `COREPACK_HOME=/opt/corepack`), damit `pnpm` im Container ohne Netz-Download läuft, auch mit schreibgeschütztem Dateisystem. Der Test `test/image.test.ts` prüft, dass beide Versionen übereinstimmen.

Chromium für Playwright: Das Image enthält Playwright in der Version aus dem Lockfile (`ARG PLAYWRIGHT_VERSION`, der Test vergleicht beide) und den Browser samt apt-Abhängigkeiten, installiert beim Bauen (`playwright install chromium --with-deps`) nach `/opt/playwright` (`PLAYWRIGHT_BROWSERS_PATH`, für alle lesbar). Der Agent führt e2e-Specs damit ohne Netz selbst aus. Kein `--no-sandbox` im Image. Selbsttest: `docker run --rm quine-sandbox sh /opt/quine/selftest.sh` (`playwright --version`, Chromium headless mit einer `data:`-Seite).

Stand des Images: Label `quine.image.version` (`ARG IMAGE_VERSION`, gleich `IMAGE_REVISION` in `src/provider.ts`). Ein vorhandenes Standard-Image mit anderem oder fehlendem Label (z. B. ein altes ohne Chromium) gilt als veraltet; `create` baut es neu. Bei Änderungen am Image beide Werte hochzählen.

Alte Image-Versionen: Nach einem erfolgreichen Neubau und im stündlichen Lauf des Workers entfernt `pruneOldImages()` Images mit dem Label `quine.image.version` und einem anderen Wert als `IMAGE_REVISION`, die kein Container (auch kein gestoppter) nutzt, per `docker image rm` ohne `-f`. Fremde Images ohne das Label bleiben unberührt; ein noch genutztes Image (z. B. von einem anderen Worker) bleibt stehen. `diskUsage()` liefert freien und gesamten Platz des Arbeitsordners und des Docker-Datenordners (für die Platzgrenze des Workers).

Bauen: `pnpm --filter @quine/plugin-sandbox-docker image:build` (oder automatisch beim ersten `create`, `autoBuildImage`).

## Standardgrenzen

| Option | Standard |
| --- | --- |
| `memory` | `8g` |
| `cpus` | `4` |
| `pidsLimit` | `4096` |

Auf kleinen Hosts können diese Werte Docker-Fehler auslösen; dann in der Plugin-Konfiguration senken.

`cpus` wird beim Start eines Containers auf die Zahl der CPUs begrenzt, die Docker meldet (`docker info`). Docker lehnt größere Werte sonst ab, etwa auf kleinen Rechnern, bei knapper Einstellung von Docker Desktop oder auf CI-Runnern mit 2 CPUs.

Fehler und Rückfall beim Bau: Die volle Ausgabe von `docker build` steht (geschwärzt, gekürzt) im Worker-Log. Meldungen zu Docker-Fehlern zeigen das Ende der Ausgabe, wo die Ursache steht. Scheitert der Neubau eines veralteten Standard-Images, arbeitet `create` mit dem vorhandenen Image weiter (Warnung im Log einmal je Sperrzeit; 30 Minuten lang baut kein `create` erneut, danach wird wieder gebaut); fehlt das Image ganz, scheitert `create` mit `image_failed`.

## Mounts und weitere Repos

Mounts sind schreibgeschützt, außer die Quelle liegt unter `writableMountRoots`. Ziele unter `/workspace` sind verboten – mit einer Ausnahme für Projekte mit mehreren Repos (Entscheidung 0039): `/workspace/<id>` mit `<id>` passend zu `[a-z0-9-]{1,20}`, nur beschreibbar, Quelle (auch der reale Pfad) unter `writableMountRoots`, kein Symlink. `/workspace`, `/workspace/.git` und tiefere Pfade bleiben verboten. `writableMountRoots` muss deshalb den Klon-Ordner des Workers für weitere Repos enthalten. Das Plugin meldet dafür die Fähigkeit `multiRepoMounts` (`provider.capabilities`, Auskunft auch in `quine-plugin.json`); der Worker lässt Mehr-Repo-Projekte nur mit ihr zu.
