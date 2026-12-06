# Verifizierung mit echtem Docker

| Datum | Umgebung | Ergebnis |
| --- | --- | --- |
| 2026-12-06 | GitHub Actions, ubuntu-latest (Linux, Docker Engine) | Image gebaut; Integrationstests: Isolation ohne Netz, Allowlist über Egress-Proxy, direkte Verbindungen gesperrt, Zeitlimit, Aufräumen. Eine falsche Erwartung im Test (Log-Zeile vor Namensauflösung) korrigiert. |
| 2026-12-06 | Windows 11, Docker Desktop (Engine 28.0.4, linux/amd64), **vom Coding-Agenten ausgeführt** (Runde 5) | Image gebaut (mit den festen Versionen aus Entscheidung 0008); alle 14 Integrationstests grün, dazu mit `QUINE_TEST_INTERNET=1` der Test mit echtem Internetzugriff; danach keine Container und Netze übrig. Einzelheiten unten. |
| offen | Windows, Docker Desktop, **von Hand durch den Betreiber** | `pnpm --filter @quine/plugin-sandbox-docker test` bei laufendem Docker Desktop; Eintrag oben ergänzen oder ersetzen, falls gewünscht |

## Einzelheiten zum Lauf unter Windows (2026-12-06)

Umgebung: Windows 11, Docker Desktop (Engine 28.0.4, `linux/amd64`), Node 24.8.0, Git 2.48.1 (Windows). Das Image `quine-sandbox:latest` hat das Plugin beim ersten `create` selbst aus `image/Dockerfile` gebaut: Basis `node:22-bookworm-slim@sha256:be979e55…`, im Image bestätigt mit `claude --version` (2.1.330 (Claude Code)) und `codex --version` (codex-cli 0.174.0).

Belegt:

- `create` → `git status` → `destroy`: Klon auf dem richtigen Branch, danach sind Container, Proxy, beide Netze und der Ordner weg.
- Rechte: Der Klon ist beschreibbar (auf dem Host sichtbar), ein schreibgeschützter Mount ist nicht beschreibbar, das übrige Dateisystem ist schreibgeschützt, der Prozess läuft nicht als root, hat keine Capabilities (`CapEff` = 0) und `NoNewPrivs`.
- Netz: Ohne `networkAllow` gibt es keine Verbindung nach außen. Mit `networkAllow` kommt man am Proxy vorbei nicht hinaus; der Proxy gibt für nicht erlaubte Hosts und Ports 403, für erlaubte Hosts geht es weiter (ohne Auflösung 502), und er protokolliert Host und Port. Der Rechner des Workers ist aus der Sandbox nicht erreichbar (`host.docker.internal`, Gateway-Adressen). Mit Internet: `example.org` erreichbar, `example.com` nicht. Ein Probelauf der CLI mit ungültigem Token bekam über den Proxy die echte 401-Antwort von `api.anthropic.com`.
- `exec`: Zeitlimit mit Exitcode 124, der Container lebt weiter.
- `spawn`: Zeilen kommen mit Pausen fortlaufend an (nicht erst am Ende), stderr und Exitcode stimmen, `stdin` wird geschrieben und geschlossen (lange Zeilen mit Umlauten bleiben heil), Zeitlimit liefert 124 und der Prozess ist im Container weg, `kill()` beendet den Prozess im Container (SIGTERM; bei ignoriertem SIGTERM nach 5 s SIGKILL), `env` gilt nur für diesen Prozess und taucht weder in `docker inspect` noch in anderen Prozessen noch im Container-Log auf.
- Aufräumen nach einem fehlgeschlagenen `create` (nicht vorhandenes Image).

Nicht geprüft:

- macOS, rootless Docker, Podman. Die Zuordnung der UID im Klon (`--user`) ist unter Windows nicht ausgeübt; die CI auf Linux deckt sie ab.
- **Prozessbaum bei `kill()`:** Beendet wird der gestartete Hauptprozess. Kindprozesse, die er selbst gestartet hat, laufen bis zum `destroy` des Containers weiter.
- IPv6.
