Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `plugins/storage-sqlite` an, das `StorageProvider` aus dem SDK erfüllt.

- SQLite über Drizzle (aktuelle Doku prüfen), WAL-Modus, Fremdschlüssel an.
- Tabellen für projects, tasks, plans, runs, evidence, jobs. UUIDs als Text, Zeitstempel als ISO-Text, Arrays und Objekte als JSON-Text.
- Migrationen mit drizzle-kit, `migrate()` führt sie aus.
- `jobs.claim(kinds, lockMs)` holt und sperrt atomar den ältesten fälligen Job (`status = queued` oder abgelaufene Sperre, `runAfter` erreicht) in einer Transaktion.
- `factory-plugin.json` mit `extensionPoint: "storage"`, `filesystem: "data-dir"`, Konfiguration `path` (Standard `data/factory.db`).

Tests: CRUD aller Repos, zehn parallele `claim`-Aufrufe vergeben jeden Job genau einmal, abgelaufene Sperren werden neu vergeben, `fail` mit `retryAfter`.
