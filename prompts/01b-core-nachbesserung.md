Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/0001-runde-1.md. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Runde 1 nach Entscheidung 0001 nachbessern.

1. `packages/plugin-sdk` wurde vom Betreiber geändert (neue Status `approved`, `cancelled`; `WorkflowEvent` im SDK; `task.status` mit `via`; Export-Bedingung `source`). Diese Änderungen übernehmen, NICHT weiter ändern.
2. `packages/core`: eigenes `WorkflowEvent` entfernen und das aus dem SDK verwenden. `next()` exakt nach der Tabelle „Zustandsübergänge (verbindlich)“ umsetzen. Für `retry` braucht `next()` die Information, ob ein freigegebener Plan existiert (zusätzlicher Parameter).
3. Plugin-Host: Wildcards nur `*.domain` mit Warnung beim Laden; nicht leere Konfiguration ohne `configSchema` ablehnen.
4. `paths`-Mapping in `packages/core/tsconfig.json` entfernen; Auflösung über die Bedingung `source` prüfen (`pnpm typecheck` ohne vorherigen Build).
5. SPEC.md, Abschnitt „Workflow einer Aufgabe“, durch einen Verweis auf die Tabelle in docs/decisions/0001-runde-1.md und die Kurzform des Ablaufs ersetzen.

Tests: jede Zeile der Übergangstabelle als erlaubter Übergang, dazu alle übrigen Kombinationen als verboten (tabellengetrieben), Wildcard-Fälle, Konfiguration ohne Schema.
