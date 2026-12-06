Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/0005-runde-3-server.md. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Runde 3 nach Entscheidung 0005 nachbessern. `packages/plugin-sdk` wurde vom Betreiber geändert (`jobs.get`, `jobs.extend`, `FactoryEvent` `server.error`). Übernehmen, NICHT weiter ändern.

1. `plugins/storage-sqlite`: `jobs.get(id)` und `jobs.extend(id, lockToken, lockMs)` umsetzen. `extend` prüft ID, Token und `status = 'locked'` in einer UPDATE-Anweisung wie `complete`, sonst `LockLostError` bzw. `NotFoundError`. Tests.
2. `apps/server`:
   - Worker-Endpunkte lesen Token, Versuche und Lauf über `jobs.get` aus dem Job (Lauf-ID im `payload`). `runId` im Body von `complete`/`fail` entfernen. Nach Neustart des Servers müssen `complete`, `fail` und Limit-Pause korrekt funktionieren (Test: neue Server-Instanz auf derselben Datenbank).
   - Herzschlag: `POST /worker/runs/:id/events` verlängert die Sperre; neuer Endpunkt `POST /worker/jobs/:id/heartbeat` mit `lockToken`. `QUINE_LOCK_MS` Standard 5 Minuten.
   - Abhängigkeiten: `plan`-Jobs dürfen vor Erledigung der Abhängigkeiten laufen, `build` wartet. Aufgaben mit `cancelled`/`failed`-Abhängigkeit in der API als `blockedBy: [{ id, status }]` ausweisen.
   - `server.error` als echtes `FactoryEvent` über den Event-Bus senden (ohne Stacktrace, ohne Secrets).
   - `QUINE_HOST` ungleich `127.0.0.1`/`localhost`/`::1` → Start nur mit `QUINE_UI_TOKEN`; dann Bearer-Token für `/api` und `/events`.
3. ARCHITECTURE.md (Abschnitte Server und storage-sqlite) anpassen.

Tests für alle Punkte, insbesondere: Neustart-Fall, abgelaufene Sperre trotz Herzschlag nicht verloren, Herzschlag mit falschem Token → 409, Planung vor Abhängigkeit, Build wartet, `blockedBy`, UI-Token-Pflicht.
