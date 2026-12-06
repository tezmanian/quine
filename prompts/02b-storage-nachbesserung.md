Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/0004-runde-2-sqlite.md. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: `plugins/storage-sqlite` nach Entscheidung 0004 nachbessern.

1. `packages/plugin-sdk` wurde vom Betreiber geändert (`Job.lockToken`, `Job.lastError`, neue Signaturen von `complete` und `fail`). Übernehmen, NICHT weiter ändern.
2. Schema: Spalte `lock_token` (Text, NULL) in `jobs`; Migration mit `db:generate` erzeugen und einchecken.
3. `claim` erzeugt bei jeder Vergabe einen neuen zufälligen Token und gibt ihn im `Job` zurück.
4. `complete(id, lockToken)` und `fail(id, lockToken, error, retryAfter?)` ändern den Job nur, wenn `id`, `lock_token` und `status = 'locked'` passen (eine einzige UPDATE-Anweisung, betroffene Zeilen prüfen). Sonst: unbekannte ID → `NotFoundError`, sonst → neue Klasse `LockLostError` mit Job-ID. Danach ist `lock_token` NULL.
5. `toJob` liefert `lockToken` und `lastError`, wenn gesetzt.
6. ARCHITECTURE.md, Abschnitt `plugins/storage-sqlite`, um Token und `LockLostError` ergänzen.

Tests: Token ändert sich bei erneuter Vergabe nach abgelaufener Sperre; alter Token wird bei `complete` und `fail` mit `LockLostError` abgewiesen, der Job bleibt beim neuen Inhaber; richtiger Token schließt ab; `lastError` ist nach `fail` lesbar; vorhandene Tests an die neuen Signaturen anpassen.
