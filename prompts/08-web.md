Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0005, 0006, 0010 und 0013). Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm -r build`, `pnpm typecheck` und `pnpm test` grün sind.

## Teil A: `apps/server` (Entscheidung 0013, Punkt 2)

- Standardport `3001`.
- `POST /api/events-ticket`, `/events?ticket=…`, `?access_token=` entfernen, Ursprung über `QUINE_WEB_ORIGIN` prüfen.
- Verlauf der Lauf-Ereignisse als JSONL je Lauf im Datenordner, `GET /api/runs/:id/events`.
- `POST /api/tasks/:id/request-changes` mit Kommentar (an den nächsten Plan und als PR-Kommentar).
- Tests für alles Neue (Ticket abgelaufen, doppelt benutzt, falscher Ursprung, Verlauf nach Neustart lesbar, Kürzung bei 5 MB, request-changes in jeder Stufe).

## Teil B: `apps/web` (Entscheidung 0013, Punkte 1, 3 und 4)

Next.js 16, App Router, TypeScript strict, Tailwind, shadcn/ui (aktuelle Doku prüfen). Port `3000`. Zugriff auf den Server nur aus dem Next.js-Server heraus (`QUINE_SERVER_URL`, optional `QUINE_UI_TOKEN`); der Browser bekommt nur das WebSocket-Ticket. Seiten und Funktionen wie in Entscheidung 0013, Punkt 3.

## Teil C: Tests

- Unit-Tests (vitest) für Zusammenfassen der Dateiänderungen, Board-Gruppierung, Formular aus `configSchema`.
- Playwright-Smoke-Test gegen echten Server und Fake-Agent wie in Entscheidung 0013, Punkt 5. In der CI als eigener Job mit installierten Browsern; `.github/workflows/ci.yml` entsprechend ergänzen.

ARCHITECTURE.md und SPEC.md anpassen.
