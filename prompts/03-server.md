Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0001 und 0004). Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/server` an (Node 22+, TypeScript strict, Hono mit `@hono/node-server`, WebSocket; aktuelle Doku prüfen).

## Start und Konfiguration

- Datenordner aus `QUINE_DATA_DIR` (Standard `./data`), als absoluter Pfad aufgelöst und beim Start angelegt (Entscheidung 0004, Punkt 9).
- Secrets: Umgebungsvariablen, dazu optional `QUINE_DATA_DIR/.env` beim Start laden (Entscheidung 0001, Punkt 8). Über `envSecretSource` an den Plugin-Host übergeben. Secrets nie loggen, nie über die API ausgeben.
- Plugin-Host aus `packages/core` starten. Storage-Plugin (`@quine/plugin-storage-sqlite`) mit absolutem `path` = `<QUINE_DATA_DIR>/quine.db` laden und `migrate()` beim Start aufrufen. Der Server ist der einzige Schreiber der Datenbank.
- Plugin-Konfiguration (ohne Secrets) liegt in `QUINE_DATA_DIR/plugins.json`; der Server liest sie beim Start und schreibt sie bei Änderungen über die API.
- Event-Bus mit `onError`: Fehler loggen und als Fehlerereignis an die UI senden, nie bis zum Aufrufer durchschlagen lassen (Entscheidung 0001, Punkt 12).

## Workflow

- Jede Statusänderung einer Aufgabe läuft über `next()` aus `packages/core` und erzeugt ein `task.status`-Ereignis mit `via` (das `WorkflowEvent`) und optional `reason`. Status nie direkt setzen.
- Verbotene Übergänge (`InvalidTransitionError`) → HTTP 409.

## REST-API (für die UI)

- Projekte anlegen/lesen (Automatisierungsstufe, `maxParallelRuns`, `intakeLabel`).
- Aufgaben anlegen (Chat), lesen, abbrechen (`cancel`), erneut versuchen (`retry`).
- Pläne lesen; freigeben (`plan-approved`), ablehnen mit Kommentar (`plan-rejected`); manueller Start in Stufe `suggest` (`start-requested`).
- Läufe lesen.
- Plugins auflisten (Name, Erweiterungspunkt, Ladefehler) und Konfiguration lesen/setzen (gegen `configSchema`).

## Worker-API

- Schutz: Bearer-Token aus `QUINE_WORKER_TOKEN`; ohne gesetztes Token startet der Server die Worker-API nicht.
- `POST /worker/claim` → nächster Job inklusive `lockToken`, oder 204.
- `POST /worker/runs/:id/events` nimmt `AgentEvent`s an und verteilt sie als `run.event`.
- `POST /worker/jobs/:id/complete` und `/fail` verlangen `lockToken` im Body. `LockLostError` → HTTP 409, `NotFoundError` → 404.

## Scheduler

- Respektiert `maxParallelRuns` je Projekt, Priorität und `dependsOn`.
- Höchstens 3 Versuche je Job (konfigurierbar). Danach `fail()` ohne `retryAfter` und `run-failed` bzw. `step-failed` an der Aufgabe (Entscheidung 0004, Punkt 4).
- `usage.limitHit`: Lauf `limit-paused`, Aufgabe über `run-paused` zurück nach `queued`, Job mit `runAfter = resetsAt` neu einreihen (Entscheidung 0001, Punkt 3).

## Tests

API-Tests für alle Endpunkte (mit `:memory:`-Datenbank oder temporärem Ordner), Worker-API mit falschem/fehlendem Token und abgelaufener Sperre (409), Scheduler-Tests für Parallelität, Abhängigkeiten, Versuchsgrenze und Limit-Pause.
