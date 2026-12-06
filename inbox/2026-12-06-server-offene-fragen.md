# Runde 3 (apps/server): offene Fragen

Stand: 2026-12-06. Die Runde ist grün (`pnpm test`, `pnpm typecheck`, `pnpm -r build`). Wo die Vorgaben offen waren, steht die Annahme dabei. Das SDK ist unverändert.

## Was die Aufgabe offen ließ

1. **Wie kommt der Plan vom Worker zum Server?** Die Worker-API aus der Aufgabe hat nur `claim`, `events`, `complete`, `fail`. Ich habe `POST /worker/jobs/:id/complete` um `result.plan` erweitert (bei `plan`-Jobs Pflicht); Build-Ergebnisse (PR-Link o. ä.) gibt es noch nicht, `result.summary` landet am Lauf. Passt das, oder soll es einen eigenen Endpunkt geben?
2. **Zwei Job-Arten:** `plan` (Aufgabe in `planning`) und `build` (Aufgabe in `queued`). `analyze`/`check`/`review` aus `Run["phase"]` gibt es noch nicht.
3. **Triage:** Phase 1 hat keinen Triage-Agenten. Neue Aufgaben gehen sofort über `triage` und `triaged` nach `planning`; `waiting-for-info` ist damit über die API nicht erreichbar. (`QuineOptions.autoTriage = false` schaltet das ab.) Gewünscht?
4. **Ablehnen:** `reject` führt über `plan-rejected` sofort weiter über `replan` nach `planning`, das neue Planen startet also von selbst; die Ablehnung samt Kommentar sieht der Worker in `plans` des nächsten `claim`.
5. **Autopilot und Planfreigabe:** Ein im Autopilot automatisch freigegebener Plan bekommt `approval.by = "autopilot"`. Sonst führte `retry` (Regel „freigegebener Plan vorhanden“) nach einem Build-Fehler wieder in die Planung.
6. **Scheduler „auf Zug“:** Jobs entstehen erst, wenn ein Worker `claim` ruft. Der Speicher kennt weder Priorität noch Projekt (`claim` nimmt den ältesten fälligen Job), also entscheidet der Server vorher, welche Aufgabe dran ist. Folge: Die Job-Tabelle enthält nur Arbeit, die ein Worker gerade bekommen hat, plus Wiederholungen und Fortsetzungen.
7. **Abhängigkeiten:** Eine Abhängigkeit muss `done` sein, auch für die Planung. Eine abgebrochene oder fehlgeschlagene Abhängigkeit blockiert die Aufgabe dauerhaft (bis jemand sie abbricht). Soll die Planung schon vorher laufen dürfen?
8. **Limit-Pause:** Der alte Job wird geschlossen (`complete`), der neue mit `runAfter = resetsAt` eingereiht. Ein Worker, der danach noch `complete`/`fail` für den alten Job meldet, bekommt 409; er soll nach `limitHit` aufhören. `resetsAt` fehlt oder liegt in der Vergangenheit: Wartezeit `QUINE_LIMIT_FALLBACK_MS` (15 min) bzw. sofort.
9. **Sperren im Speicher:** Das SDK hat kein „Job nachschlagen“. Der Server merkt sich `lockToken`, Versuchszahl und Lauf der laufenden Vergaben im Arbeitsspeicher. Nach einem Neustart fehlt das: `complete`/`fail` funktionieren dann nur mit `runId` im Body (Versuchszahl gilt als 1), und eine Limit-Pause schließt den alten Job nicht (er läuft mit seiner Sperre aus). Vorschlag für das SDK: `jobs.get(id)` oder `Job.attempts` im Ergebnis von `complete`/`fail`.
10. **Sperrdauer:** Es gibt keinen Herzschlag, der eine Sperre verlängert (`jobs.extend`). Deshalb ist `QUINE_LOCK_MS` mit 30 Minuten großzügig; ein Agent-Lauf, der länger dauert, verliert seinen Job. Vorschlag für das SDK: `jobs.extend(id, lockToken, lockMs)`; die Ereignisse eines Laufs könnten als Herzschlag dienen.
11. **UI-API ohne Anmeldung:** `/api` und `/events` sind offen, der Server lauscht deshalb nur auf `127.0.0.1`. Für Betrieb im Netz braucht es eine Anmeldung (eigene Entscheidung).
12. **Plugin-Konfiguration:** Änderungen gelten erst nach einem Neustart (`restartRequired`). Der Pfad der Datenbank lässt sich nicht setzen (`managed_by_server`).
13. **Fehlerereignis:** `server.error` ist kein `FactoryEvent` (das SDK kennt keinen Fehlertyp), sondern eine zusätzliche Nachricht auf `/events`. Vorschlag für das SDK: `FactoryEvent` um `{ type: "server.error" }` erweitern.

## Abhängigkeiten (für den PR-Text)

- `hono`, `@hono/node-server`: HTTP; die Aufgabe nennt Hono. `@hono/node-ws` ist veraltet (Hinweis in dessen README), WebSocket läuft deshalb über `upgradeWebSocket` aus `@hono/node-server` 2.x.
- `ws` (und `@types/ws`): WebSocket-Server, verlangt `@hono/node-server`.
- `zod`: Prüfung der Eingaben, schon im Kern in Gebrauch.
- `vitest`, `@types/node`: wie in den anderen Paketen.
- Kein Paket für `.env`: Der Parser (`src/dotenv.ts`) ist eigen (Zeilen `KEY=VALUE`, Kommentare, Anführungszeichen), um keine Abhängigkeit zu brauchen.

## Hinweise

- Die Server-Tests laden das echte Storage-Plugin über den Plugin-Host. Der Host bevorzugt `dist/index.js`, wenn es existiert; ein veralteter Build des Plugins würde also getestet statt der Quelle (`pnpm -r build` vor den Tests oder `dist/` löschen).
- Den Server selbst habe ich nicht gestartet (kein Dauerlauf in dieser Umgebung); `listen()` ist mit einem echten Port in den WebSocket-Tests geprüft.
