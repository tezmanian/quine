# Quine

Quine nimmt Aufgaben in einem Chat entgegen, lässt einen Coding-Agenten (Claude Code mit dem eigenen Abo) einen **Plan**
schreiben, wartet auf deine **Freigabe**, setzt ihn in einer **Docker-Sandbox** um, pusht einen Branch und öffnet einen
**Pull Request** auf GitHub. Du prüfst den Diff und mergst. Der Agent hat nie Zugriff auf deine Zugangsdaten für GitHub, und
Menschen entscheiden an den Toren: Plan-Freigabe und Merge.

```
Browser ──► Web-UI (:3000) ──► Server (:3001) ◄── Worker ──► Docker-Sandbox + Agent
                                   │                  │
                              SQLite + Plugins    GitHub (Push)
```

- **Server:** REST-API, WebSocket für das Live-Log, Scheduler, Pull Requests, einziger Schreiber der Datenbank (SQLite).
- **Worker:** holt Jobs, startet je Lauf eine Sandbox und den Agenten, committet und pusht auf dem Rechner (nicht im Container).
- **Web-UI:** Projekte, Aufgaben senden, Board, Plan freigeben, Live-Log, Plugins. Mit einem auth-Plugin (z. B. GitHub) meldet man sich über `/login` an, Admins verwalten Benutzer unter `/admin/users`; die Rückrufadresse beim Anbieter ist `<QUINE_WEB_PUBLIC_URL>/auth/callback/<anbieter>`, `QUINE_WEB_PASSWORD` ist dann abgeschaltet.
- **Plugins:** Agent (Claude Code), Sandbox (Docker), Repo-Hoster (GitHub), Speicher (SQLite). Alles hinter Schnittstellen aus `packages/plugin-sdk`.

Stand: **Phase 1** (Chat-Aufgabe bis Pull Request, ein Nutzer, ein Rechner). Was dazugehört und was nicht, steht in [SPEC.md](SPEC.md).

## Schnellstart

Voraussetzungen: Node 22+, pnpm, Git 2.31+, Docker, Claude-Abo, GitHub-Konto. Ausführlich: **[docs/INSTALL.md](docs/INSTALL.md)**.

```bash
pnpm install
pnpm -r build
pnpm quine doctor --fix     # prüft alles, legt Datenordner und QUINE_WORKER_TOKEN an
# Secrets in data/.env eintragen: CLAUDE_CODE_OAUTH_TOKEN, GITHUB_TOKEN
pnpm quine                  # startet Server, Worker und Web-UI; Strg+C beendet alles
```

Dann http://localhost:3000 öffnen, ein Projekt anlegen und eine Aufgabe senden.

## Befehle

| Befehl | Wirkung |
| --- | --- |
| `pnpm quine` | startet Server, Worker und Web-UI aus dem Build (drei Prozesse, gemeinsame Ausgabe) |
| `pnpm quine doctor [--fix] [--repo owner/name]` | prüft die Einrichtung (Versionen, Docker, Image, Secrets, GitHub-Zugriff, Ports, Build) |
| `pnpm e2e:phase1 -- --repo owner/name [--merge]` | Abnahme von Phase 1 gegen eine laufende Instanz ([docs/phase-1-abnahme.md](docs/phase-1-abnahme.md)) |
| `pnpm -r build` | baut alles (nötig vor `pnpm quine` und nach jedem `git pull`) |
| `pnpm typecheck`, `pnpm test` | Typprüfung und Tests (für die Entwicklung) |

## Für die Entwicklung

Die Regeln für Menschen und Coding-Agenten stehen in [AGENTS.md](AGENTS.md), der Aufbau in [ARCHITECTURE.md](ARCHITECTURE.md),
die Entscheidungen in [docs/decisions/](docs/decisions/), offene Fragen in [inbox/](inbox/). Jeder Baustein hat ein
`README.md` oder `VERIFIED.md` mit dem, was geprüft ist und was nicht (`plugins/*`).

```
apps/       server, worker, web, cli (pnpm quine)
packages/   plugin-sdk (der Vertrag), core (Plugin-Host, Workflow-Engine)
plugins/    agent-claude-code, sandbox-docker, scm-gitea, scm-github, scm-gitlab, storage-sqlite, tracker-gitea-issues, tracker-github-issues, tracker-gitlab-issues
docs/       INSTALL.md, phase-1-abnahme.md, decisions/
```

Tests brauchen einen aktuellen Build (`pnpm -r build`), weil der Plugin-Host `dist/` vor der Quelle lädt. Der Smoke-Test der
Web-UI (`pnpm --filter @quine/web test:e2e`) braucht einen Browser und läuft in der CI als eigener Job.
