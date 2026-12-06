# Nachbesserung Runde 3 nach Entscheidung 0005: Auslegungen

Stand: 2026-12-06. `pnpm typecheck`, `pnpm test` und `pnpm -r build` sind grün. Das SDK ist unverändert. Drei Stellen habe ich ausgelegt; bitte bestätigen oder korrigieren.

1. **Welcher Job gehört zu `POST /worker/runs/:id/events`?** Das SDK kann Jobs nur über ihre ID nachschlagen (`jobs.get`), nicht über den Lauf. Solange der Server läuft, merkt er sich `Lauf → Job` (reine Abkürzung). Nach einem Neustart gibt der Worker den Job mit `?jobId=<Job-ID>` an; ohne die Angabe nimmt der Server die Ereignisse an, verlängert aber keine Sperre, und eine Limit-Pause kann den alten Job nicht schließen (er läuft mit seiner Sperre aus und setzt den Lauf dann fort). `complete`, `fail` und `heartbeat` haben die Job-ID im Pfad und brauchen nichts davon. Vorschlag für das SDK, damit auch das entfällt: `Run.jobId?: Id` oder `jobs.find(payloadKey)`.
2. **Events tragen keinen Token.** Ein Worker, dessen Sperre abgelaufen ist und dessen Job inzwischen neu vergeben wurde, kann über `runs/:id/events` die Sperre des neuen Inhabers verlängern (der Server liest den Token selbst aus dem Job). Das stört nicht, kann aber einen Hänger verlängern. Vorschlag: Worker schicken den `lockToken` zusätzlich als Header `X-Quine-Lock-Token`, der Server prüft ihn, sobald er mitkommt.
3. **`/events` mit `?access_token=`.** Browser können bei WebSockets keine Header setzen. Deshalb akzeptiert `/events` das UI-Token auch als Abfrageparameter (nur dort, `/api` verlangt den Header). Tokens in URLs können in Zugriffsprotokollen von Proxys landen; wenn die UI (Runde 8) ein Cookie oder ein kurzlebiges Ticket nutzt, kann der Parameter wieder raus.

## Kleinere Festlegungen

- `blockedBy` zeigt nur Abhängigkeiten mit Status `cancelled` oder `failed` (die nicht von selbst weitergehen). Aufgaben, die selbst `done` oder `cancelled` sind, haben immer `blockedBy: []`.
- `server.error` schwärzt die bekannten Secrets (Worker-Token, UI-Token, die Werte der in den Manifesten geladener Plugins freigegebenen Secrets). Was sonst in einer Fehlermeldung steht, wird nicht erkannt; deshalb nur die erste Zeile und höchstens 300 Zeichen.
- Der Herzschlag verlängert um `QUINE_LOCK_MS` ab jetzt und nie kürzer als die bisherige Frist.

## Hinweis `dist/`

Die Server-Tests laden das Storage-Plugin über den Plugin-Host, und der bevorzugt `dist/index.js`, wenn es existiert. Nach Änderungen am Plugin (hier: `jobs.get`/`jobs.extend`) schlagen die Server-Tests mit einem alten Build mit `Interner Fehler` fehl, bis `pnpm -r build` neu gelaufen ist oder `dist/` fehlt. In der CI gibt es kein `dist/`. Wird in Runde 9 (Build vor Tests) gelöst, wie in Entscheidung 0005 vermerkt.
