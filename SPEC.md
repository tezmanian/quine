# SPEC: Quine

Stand: 2026-12-05 · Phase 0

Die Spezifikation steht nach Themen in `docs/spec/`, eine Datei je Thema.

- **Geändertes Verhalten:** die passende Themendatei anpassen (umschreiben, nicht unten anhängen).
- **Neuer Baustein oder neues Thema:** neue Datei anlegen und hier unter „Themen“ eine Zeile einfügen, alphabetisch nach Dateiname.
- `apps/server/test/docs-index.test.ts` prüft, dass jede Datei hier verlinkt ist, jeder Link auf eine Datei zeigt und die Themen sortiert sind.

## Grundlagen

- [Zweck](docs/spec/zweck.md)
- [Feste Regeln](docs/spec/feste-regeln.md)
- [Scope Phase 1 (Bootstrap mit Craft Anything)](docs/spec/scope-phase-1.md)

## Themen

- [Abnahmetest Selbstreplikation (Phase 6)](docs/spec/abnahmetest-selbstreplikation.md)
- [Agenten je Projekt (Entscheidung 0036, Baustein A)](docs/spec/agenten-je-projekt.md)
- [Artefakte je Lauf (Playwright-Berichte, Screenshots, Coverage)](docs/spec/artefakte-je-lauf.md)
- [Audit-Log](docs/spec/audit-log.md)
- [Aufgaben aus dem Chat (Entscheidung 0042, Baustein A)](docs/spec/aufgaben-aus-dem-chat.md)
- [Automatisch mergen (Entscheidung 0030)](docs/spec/automatisch-mergen.md)
- [Automatisierungen je Projekt (Entscheidung 0047, Bausteine A, B und C)](docs/spec/automatisierungen-je-projekt.md)
- [Befehlspalette und Tastenkürzel (Web-UI)](docs/spec/befehlspalette-und-tastenkuerzel.md)
- [Benachrichtigungen (Webhook, ntfy, E-Mail)](docs/spec/benachrichtigungen.md)
- [Benutzer, Anmeldung und Rollen](docs/spec/benutzer-anmeldung-und-rollen.md)
- [Board-Ansichten und teilbare Links](docs/spec/board-ansichten-und-teilbare-links.md)
- [Branch-Namen per Vorlage (`scm.branchTemplate`)](docs/spec/branch-namen-per-vorlage.md)
- [Einstellungen in der Web-UI](docs/spec/einstellungen-in-der-web-ui.md)
- [Export und Import](docs/spec/export-und-import.md)
- [Externe MCP-Server (Entscheidung 0037, Baustein A)](docs/spec/externe-mcp-server.md)
- [Gescheiterte Builds: Patch statt verlorener Arbeit](docs/spec/gescheiterte-builds-patch-statt-verlorener-arbeit.md)
- [Große Aufgaben in Teil-Tickets zerlegen (Entscheidung 0040, Bausteine A und B)](docs/spec/grosse-aufgaben-in-teil-tickets-zerlegen.md)
- [Hinweis auf neue Version](docs/spec/hinweis-auf-neue-version.md)
- [Klärung im Ticket (Entscheidung 0034, Bausteine A und B)](docs/spec/klaerung-im-ticket.md)
- [MCP-Zugang (Entscheidung 0032, Bausteine A und B)](docs/spec/mcp-zugang.md)
- [Mehrsprachigkeit der Web-UI](docs/spec/mehrsprachigkeit-der-web-ui.md)
- [Nachweise (Evidence-Store, Entscheidung 0043, Bausteine A bis C)](docs/spec/nachweise.md)
- [Nicht im Scope von Phase 1](docs/spec/nicht-im-scope-von-phase-1.md)
- [Planung mit Prüfern](docs/spec/planung-mit-pruefern.md)
- [PR-Gruppe über mehrere Repos (Entscheidung 0039, Baustein B)](docs/spec/pr-gruppe-ueber-mehrere-repos.md)
- [Projekte mit mehreren Repos (Entscheidung 0039, Baustein A)](docs/spec/projekte-mit-mehreren-repos.md)
- [Projektwissen (Entscheidung 0033, Bausteine A und B)](docs/spec/projektwissen.md)
- [Prompts je Rolle](docs/spec/prompts-je-rolle.md)
- [Qualitäts-Scorecard je Projekt (Prüfungen vor dem Merge, Gesundheitswert)](docs/spec/qualitaets-scorecard-je-projekt.md)
- [Repos und PR-Gruppe in der Web-UI (Entscheidung 0039, Baustein C)](docs/spec/repos-und-pr-gruppe-in-der-web-ui.md)
- [Review in Quine: Reiter „Änderungen“](docs/spec/review-in-quine-reiter-aenderungen.md)
- [Review erst nach fertiger CI (`review.waitForCi`)](docs/spec/review-nach-ci.md)
- [Skills aus dem Repo](docs/spec/skills-aus-dem-repo.md)
- [Startseite „Cockpit“](docs/spec/startseite-cockpit.md)
- [Tests in der Sandbox (`/tmp` mit exec)](docs/spec/tests-in-der-sandbox.md)
- [Ticket-Annahme](docs/spec/ticket-annahme.md)
- [Tracker-Erweiterungen (Tickets anlegen, Sub-Issues, Blocker, Typ, Status)](docs/spec/tracker-erweiterungen.md)
- [Verbindungstest für Gitea und GitLab in der Plugin-Verwaltung (Entscheidung 0041, Baustein E)](docs/spec/verbindungstest-gitea-und-gitlab.md)
- [Vorschau je PR (Screenshots der geänderten Seiten)](docs/spec/vorschau-je-pr.md)
- [Wächter-Tests vor dem Push (`pnpm test:guards`)](docs/spec/waechter-tests-vor-dem-push.md)
- [Workflow einer Aufgabe](docs/spec/workflow-einer-aufgabe.md)
- [Zuständigkeit aus CODEOWNERS (`owners.mode`)](docs/spec/zustaendigkeit-aus-codeowners.md)
- [Zwischenstände sichern und weitermachen](docs/spec/zwischenstaende-sichern-und-weitermachen.md)
