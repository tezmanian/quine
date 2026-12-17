# ARCHITECTURE

Die Architektur steht nach Themen in `docs/architecture/`, eine Datei je Thema.

- **Geändertes Verhalten:** die passende Themendatei anpassen (umschreiben, nicht unten anhängen).
- **Neuer Baustein oder neues Thema:** neue Datei anlegen und hier unter „Themen“ eine Zeile einfügen, alphabetisch nach Dateiname.
- `apps/server/test/docs-index.test.ts` prüft, dass jede Datei hier verlinkt ist, jeder Link auf eine Datei zeigt und die Themen sortiert sind.

## Grundlagen

- [Überblick](docs/architecture/ueberblick.md)
- [Monorepo](docs/architecture/monorepo.md)
- [Plugin-Pakete](docs/architecture/plugin-pakete.md)

## Themen

- [Agent-Anbindung](docs/architecture/agent-anbindung.md)
- [apps/cli](docs/architecture/apps-cli.md)
- [apps/server: Agenten in der Web-UI (Entscheidung 0036, Baustein B)](docs/architecture/apps-server-agenten-in-der-web-ui.md)
- [apps/server: Agenten (Entscheidung 0036, Baustein A)](docs/architecture/apps-server-agenten.md)
- [apps/server: Audit-Log (`audit-log.ts`, `audit-csv.ts`, `audit-retention.ts`)](docs/architecture/apps-server-audit-log.md)
- [apps/server: Aufgaben aus dem Chat (Entscheidung 0042, Baustein A: `chat-extensions.ts`, `chat-accounts.ts`, `chat-store.ts`, `chat.ts`)](docs/architecture/apps-server-aufgaben-aus-dem-chat.md)
- [apps/server: Benachrichtigungen](docs/architecture/apps-server-benachrichtigungen.md)
- [apps/server: Benutzer, Sitzungen, Rollen (Entscheidung 0017, Abschnitt 2)](docs/architecture/apps-server-benutzer-sitzungen-rollen.md)
- [apps/server: Branch-Namen (`branch-names.ts`, `scm.branchTemplate`)](docs/architecture/apps-server-branch-namen.md)
- [apps/server: CI-Dateien zurückhalten (`ci.allowChanges`, Entscheidung 0045)](docs/architecture/apps-server-ci-dateien-zurueckhalten.md)
- [apps/server: Export (Entscheidung 0024, Teil Export)](docs/architecture/apps-server-export.md)
- [apps/server: Externe MCP-Server und Tresor (Entscheidung 0037, Baustein A)](docs/architecture/apps-server-externe-mcp-server-und-tresor.md)
- [apps/server: Gespeicherte Ansichten (`saved-views.ts`, `SavedViewStore`)](docs/architecture/apps-server-gespeicherte-ansichten.md)
- [apps/server: Import (Entscheidung 0024, Teil Import)](docs/architecture/apps-server-import.md)
- [apps/server: Lokale Passwörter (Entscheidung 0023, `credentials.ts`)](docs/architecture/apps-server-lokale-passwoerter.md)
- [apps/server: MCP-Zugang (Entscheidung 0032, Bausteine A und B)](docs/architecture/apps-server-mcp-zugang.md)
- [apps/server: Projektwissen (Entscheidung 0033, Bausteine A und B)](docs/architecture/apps-server-projektwissen.md)
- [apps/server: Review in Quine (`review-diff.ts`, Reiter „Änderungen“)](docs/architecture/apps-server-review-in-quine.md)
- [apps/server: Review erst nach fertiger CI (`review.waitForCi`)](docs/architecture/apps-server-review-nach-ci.md)
- [apps/server: Ticket-Status-Abgleich (`ticket-status-sync.ts`)](docs/architecture/apps-server-ticket-status-abgleich.md)
- [apps/server: Tracker-Erweiterungen (`tracker-extensions.ts`)](docs/architecture/apps-server-tracker-erweiterungen.md)
- [apps/server: Zugangsdaten der Agenten aus dem Tresor (Entscheidung 0048, Baustein A)](docs/architecture/apps-server-zugangsdaten-der-agenten-aus-dem-tresor.md)
- [apps/server: Zugangsdaten der Agenten im Worker (Entscheidung 0048, Baustein B)](docs/architecture/apps-server-zugangsdaten-der-agenten-im-worker.md)
- [apps/server: Zuständigkeit aus CODEOWNERS (`owners.mode`)](docs/architecture/apps-server-zustaendigkeit-aus-codeowners.md)
- [apps/server](docs/architecture/apps-server.md)
- [apps/web: Mehrsprachigkeit (`src/i18n`, `src/messages`)](docs/architecture/apps-web-mehrsprachigkeit.md)
- [apps/web](docs/architecture/apps-web.md)
- [apps/worker](docs/architecture/apps-worker.md)
- [Betrieb](docs/architecture/betrieb.md)
- [Datenhaltung](docs/architecture/datenhaltung.md)
- [packages/core](docs/architecture/packages-core.md)
- [plugins/agent-claude-code](docs/architecture/plugins-agent-claude-code.md)
- [plugins/agent-codex](docs/architecture/plugins-agent-codex.md)
- [plugins/agent-gemini](docs/architecture/plugins-agent-gemini.md)
- [plugins/auth-github](docs/architecture/plugins-auth-github.md)
- [plugins/auth-local](docs/architecture/plugins-auth-local.md)
- [plugins/auth-oidc](docs/architecture/plugins-auth-oidc.md)
- [plugins/chat-discord](docs/architecture/plugins-chat-discord.md)
- [plugins/chat-matrix](docs/architecture/plugins-chat-matrix.md)
- [plugins/chat-slack](docs/architecture/plugins-chat-slack.md)
- [plugins/chat-teams](docs/architecture/plugins-chat-teams.md)
- [plugins/chat-telegram](docs/architecture/plugins-chat-telegram.md)
- [plugins/sandbox-docker](docs/architecture/plugins-sandbox-docker.md)
- [plugins/scm-gitea](docs/architecture/plugins-scm-gitea.md)
- [plugins/scm-github](docs/architecture/plugins-scm-github.md)
- [plugins/scm-gitlab](docs/architecture/plugins-scm-gitlab.md)
- [plugins/storage-sqlite](docs/architecture/plugins-storage-sqlite.md)
- [plugins/tracker-gitea-issues](docs/architecture/plugins-tracker-gitea-issues.md)
- [plugins/tracker-github-issues](docs/architecture/plugins-tracker-github-issues.md)
- [plugins/tracker-gitlab-issues](docs/architecture/plugins-tracker-gitlab-issues.md)
- [Sicherheit](docs/architecture/sicherheit.md)
