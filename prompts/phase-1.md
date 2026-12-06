# Phase 1: Reihenfolge der Runden

Jede Runde ist eine eigene Datei in `prompts/`. Erst weiter, wenn die Runde grün ist.

| Runde | Datei | Ergebnis |
| --- | --- | --- |
| 1 | `01-core.md` | Plugin-Host, Event-Bus, Workflow-Engine |
| 1b | `01b-core-nachbesserung.md` | Nachbesserung nach Entscheidung 0001 |
| 2 | `02-storage-sqlite.md` | SQLite-Storage mit Job-Tabelle |
| 2b | `02b-storage-nachbesserung.md` | Sperr-Token und lastError nach Entscheidung 0004 |
| 3 | `03-server.md` | API, Scheduler |
| 3b | `03b-server-nachbesserung.md` | Neustartfest, Herzschlag, Abhängigkeiten nach Entscheidung 0005 |
| 4 | `04-sandbox-docker.md` | Docker-Sandbox mit Worktree |
| 5 | `05-agent-claude-code.md` | Claude-Code-Adapter |
| 6 | `06-worker.md` | Worker |
| 7 | `07-scm-github.md` | GitHub-SCM |
| 7b | `07b-scm-nachbesserung.md` | Private Repos, hostPath, Run.pullRequest nach Entscheidung 0012 |
| 8 | `08-web.md` | Next.js-UI |
| 9 | `09-e2e.md` | Ende-zu-Ende: Chat-Aufgabe → PR |

Gemeinsamer Vorspann für jede Runde (steht in jeder Datei):

> Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.
