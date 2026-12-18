# Server-Tests: Stand nach der Beschleunigung

## Top 10 vorher/nachher

Messgrenze (ehrlich): Ein JSON-Lauf der ganzen Server-Suite (~186 Dateien) in der Sandbox endete mehrfach ohne Bericht (kein Ergebnis nach über 20 min, Lauf abgebrochen). Eine Top-10 der Gesamtsuite liegt deshalb nicht vor; die volle Suite prüft die CI. Gemessen wurde `test/intake.test.ts` (192 Tests, alle grün), einmal zeitgleich zu einem laufenden Gesamtlauf (also unter Last).

Nachher, `intake.test.ts`, unter Last (JSON-Reporter):

| Nr. | Test | Dauer |
| --- | --- | --- |
| 1 | Entscheidung per Label … keine zusätzliche Abfrage ohne Aufgaben, die auf eine Entscheidung warten | 3,4 s |
| 2 | Abhängigkeiten … Sonderfälle: höchstens 50 listBlockers-Aufrufe je Projekt und Durchlauf | 3,1 s |
| 3 | Ticket-Annahme … legt je Issue genau eine Aufgabe an | 2,6 s |
| 4 | Veralteter Plan: replan ab running, in-review und done keine Änderung | 2,0 s |
| 5 | Neuannahme … Issue unverändert seit dem Ende: keine Abfrage | 1,7 s |
| 6 | Quine setzt quine:freigeben und quine:ablehnen nie selbst … | 1,6 s |
| 7 | Ticket-Annahme … die Warteschlange überlebt einen Neustart | 1,3 s |
| 8 | Veralteter Plan: replan queued mit wartendem oder laufendem Build-Lauf | 1,2 s |
| 9 | Freigabe per Label: Sonderfälle … Tracker ohne die neuen Methoden | 1,2 s |
| 10 | Veralteter Plan: replan über das Statusereignis done | 1,2 s |

Die vier gemeldeten Ausreißer und weitere Änderungen (vorher nach CI-Meldung 17.12. bzw. früherer Messung, nachher in der Sandbox):

| Test | vorher | nachher |
| --- | --- | --- |
| `conflicts.test.ts` „nach 6 Läufen“ | 34 s (CI, unter Last) | 2 statt 6 Läufe im Zustand vorbereitet |
| `intake.test.ts` „gefälschter Markierungs-Kommentar …“ | 23 s (CI, unter Last) | 0,2 s unter Last, geteilter Aufbau |
| `intake.test.ts` „Web-Pause bleibt trotz fehlendem Label“ | 30 s (CI, unter Last) | 0,1 s unter Last, geteilter Aufbau |
| `mcp.test.ts` „Fenster ist konfigurierbar“ | 12 s (CI, Wanduhr-Fenster) | Test-Uhr |
| `worker-assignment.test.ts` (zwei Tests) | je > 5 s | Fake-`Date`, unter 1 s |
| `roles.test.ts` | 4,3 s | je Rolle ein Test |
| `intake.test.ts` Poll-Timer-Test | ≥ 200 ms echte Wartezeit | gefälschte Intervall-Timer |

## Umgesetzt

- Poll-Timer-Test in `intake.test.ts`: `vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })`, Ticks werden vorgespult; Datenbank und I/O bleiben echt. Dieselben Aussagen wie vorher.
- Die zwei intake-Ausreißer teilen ihren Aufbau: neuer Helfer `setupShared()` (`test/helpers.ts`) für `beforeAll`/`afterAll`; je Test ein eigenes Issue (`awaitingIssue`, `setLabelsOf` u. a.), Fake-Tracker-Zustand wird in `beforeEach` zurückgesetzt. Drei Tests („Label von vor dem Plan“, „entfernte Labels“, „gefälschter Markierungs-Kommentar“) teilen einen Server; „Web-Pause“ steht in einem eigenen Block mit geteiltem Server.

## Offen, nicht in diesem PR

- Viele Testdateien heben das Limit per `vi.setConfig({ testTimeout: 30_000 … 120_000 })` an (z. B. `auth-local.test.ts` 120 s, 60 s in rund 40 Dateien).
- `import-upload.test.ts` (3,3 s), `startup.test.ts` (3,4 s), `learning-api.test.ts` (3,3 s), `app-quality.test.ts` (3 s) liegen zwischen 3 und 4 s.
- Echte `sleep`/`setTimeout`-Wartezeiten (< 1 s) in `pause.test.ts`, `schedule-hours.test.ts`, `pull-requests.test.ts`, `events.test.ts`, `analyzer-api.test.ts`.
- `intake.test.ts`: `sleep(5)` als Zeitabstand für Zeitstempel (nicht laufzeitabhängig).
