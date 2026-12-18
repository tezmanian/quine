# Server-Tests: Stand nach der Beschleunigung

## Top 10 vorher/nachher

**Gesamtsuite in der CI** (Job `check`, Reporter mit Schwellwert): main vor dem PR (Lauf 50278865904, Commit 05b107c, `slowTestThreshold` Standard 300 ms) meldet 454 Tests über 300 ms, davon 2 über 5 s. Der PR-Kopf 2af88c3 (Lauf 50279184546, `slowTestThreshold: 5000`) meldet keinen Test über 5 s. Dauer der Server-Suite: 226,6 s vorher, 250,5 s nachher. Die Läufe lagen auf verschiedenen Runnern, die Gesamtdauer ist daher nicht vergleichbar.

Top 10 der Gesamtsuite vorher (CI, main 05b107c):

| Nr. | Datei | Test | Dauer |
| --- | --- | --- | --- |
| 1 | `worker-assignment.test.ts` | zwei zugewiesene Projekte mit fälligen Wiederholungs-Jobs … | 5,9 s |
| 2 | `worker-assignment.test.ts` | fälliger Job wird für den falschen Worker ohne Versuch zurückgestellt … | 5,9 s |
| 3 | `clarifications.test.ts` | Datei fehlt / JSON kaputt / Eintrag unlesbar (Neustart) … | 3,2 s |
| 4 | `lifecycle.test.ts` | Limit-Pause nach dem Neustart … | 2,7 s |
| 5 | `scheduler.test.ts` | Build: Lauf limit-paused … | 2,2 s |
| 6 | `inbox-reader.test.ts` | Zeitlimit mit altem Stand … | 2,1 s |
| 7 | `ticket-accounts.test.ts` | Mitglied und Betrachter werden einmal je Ereignis abgewiesen … | 1,9 s |
| 8 | `intake.test.ts` | Absturz vor dem Flush (outbox leer, Label alt) … | 1,8 s |
| 9 | `clarifications-auto.test.ts` | berechtigter Widerspruch `2: nein, …` … | 1,8 s |
| 10 | `intake.test.ts` | Gegenprobe: ohne Auto-Freigabe oder bei Ablehnung … | 1,7 s |

Nach dem PR gibt die CI nur Tests über 5 s aus (keine). Für die Top 10 vorher und nachher wurde deshalb die ganze Suite gemessen:

Gesamtsuite `apps/server` in der Sandbox, JSON-Reporter, nacheinander auf derselben Maschine: vorher auf der Merge-Basis 8c77674 (3543 Tests grün), nachher auf fc18b22 (3546 Tests grün). Tests über 5 s: vorher 2, nachher 0.

| Nr. | vorher (8c77674) | Dauer | nachher (fc18b22) | Dauer |
| --- | --- | --- | --- | --- |
| 1 | `worker-assignment` fälliger Job wird für den falschen Worker ohne Versuch zurückgestel … | 5,9 s | `startup` legt den Datenordner an und öffnet <QUINE_DATA_DIR>/quine.db; Daten … | 2,8 s |
| 2 | `worker-assignment` zwei zugewiesene Projekte mit fälligen Wiederholungs-Jobs: jeder Wo … | 5,9 s | `lifecycle` Limit-Pause nach dem Neustart: Lauf pausiert, alter Job geschlossen … | 2,4 s |
| 3 | `lifecycle` Limit-Pause nach dem Neustart: Lauf pausiert, alter Job geschlossen … | 2,4 s | `inbox-reader` Zeitlimit mit altem Stand: stale mit Schritt in der Meldung | 2,3 s |
| 4 | `scheduler` Build: Lauf limit-paused, Aufgabe zurück nach queued, neuer Job mit … | 2,2 s | `scheduler` Build: Lauf limit-paused, Aufgabe zurück nach queued, neuer Job mit … | 2,2 s |
| 5 | `inbox-reader` Zeitlimit mit altem Stand: stale mit Schritt in der Meldung | 2,2 s | `import-upload` eine große Datei geht durch (keine globale Body-Grenze): 12 MB Lauf … | 1,9 s |
| 6 | `roles` viewer, member, maintainer, admin: genau die Tabelle gilt; abgewies … | 1,8 s | `project-repos` API: GET/PUT /projects/:id/repos, Fehler 400 mit Problemen, 404 | 1,7 s |
| 7 | `project-roles` nach oben: ein viewer wird in einem Projekt maintainer (Plan freige … | 1,7 s | `inbox-reader` Gesamtzeitlimit über alle Schritte greift, Meldung nennt Schritt un … | 1,7 s |
| 8 | `inbox-reader` Gesamtzeitlimit über alle Schritte greift, Meldung nennt Schritt un … | 1,7 s | `settings-prompts` hält die letzten 200 Einträge | 1,6 s |
| 9 | `import-upload` eine große Datei geht durch (keine globale Body-Grenze): 12 MB Lauf … | 1,6 s | `plan-check` ungültige Form wird mit 400 abgelehnt (unbekanntes Feld, falscher S … | 1,5 s |
| 10 | `startup` legt den Datenordner an und öffnet <QUINE_DATA_DIR>/quine.db; Daten … | 1,6 s | `evidence-api` Notiz anlegen, lesen, listen, löschen (Löschmarker), Audit nennt Ar … | 1,4 s |

Die vier gemeldeten Ausreißer (Sandbox: Messung von zwölf Dateien auf 8c77674 bzw. 2af88c3):

| Test | CI 17.12. (Ausreißer) | vorher, Sandbox | nachher, Sandbox |
| --- | --- | --- | --- |
| `conflicts.test.ts` „nach 6 Läufen“ | 34 s | 0,35 s | 0,25 s (2 statt 6 Läufe im Zustand vorbereitet) |
| `intake.test.ts` „gefälschter Markierungs-Kommentar …“ | 23 s | 0,22 s | 0,08 s (Aufbau in `beforeAll`) |
| `intake.test.ts` „Web-Pause bleibt trotz fehlendem Label“ | 30 s | 0,19 s | 0,07 s (Aufbau in `beforeAll`) |
| `mcp.test.ts` „Fenster ist konfigurierbar“ | 12 s | 1,3 s | 0,17 s (Test-Uhr statt Wanduhr) |

Dateidauer in der Sandbox: `worker-assignment.test.ts` 14,2 s → 3,4 s, `intake.test.ts` 47,3 s → 36,1 s, `conflicts.test.ts` 7,5 s → 6,8 s.

**Einordnung der intake-Ausreißer:** Ohne Last braucht „Web-Pause“ schon vorher samt eigenem `setup()` nur 0,19 s; die 30 s (und die 23 s beim Markierungs-Kommentar) entstanden unter der Last des CI-Runners, nicht durch einen teuren Test. Der Aufbau in `beforeAll` nimmt ihn aus der Testdauer heraus, macht ihn aber nicht billiger. Im Block „Web-Pause“ steht nur ein Test, dort wird nichts geteilt; der Aufbau zählt jetzt gegen `hookTimeout` (ebenfalls 20 s). Echte Ersparnis bringt nur der Block mit drei Tests („Label ohne gültigen Zeitpunkt“). Die Ursache, langsamer Aufbau unter Last, ist damit nicht behoben (siehe „Offen“).

## Umgesetzt

- Poll-Timer-Test in `intake.test.ts`: `vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })`, Ticks werden vorgespult; Datenbank und I/O bleiben echt. Dieselben Aussagen wie vorher.
- Die zwei intake-Ausreißer teilen ihren Aufbau: neuer Helfer `setupShared()` (`test/helpers.ts`) für `beforeAll`/`afterAll`; je Test ein eigenes Issue (`awaitingIssue`, `setLabelsOf` u. a.), Fake-Tracker-Zustand wird in `beforeEach` zurückgesetzt. Drei Tests („Label von vor dem Plan“, „entfernte Labels“, „gefälschter Markierungs-Kommentar“) teilen einen Server; „Web-Pause“ steht in einem eigenen Block mit Aufbau in `beforeAll` (ein Test, also keine Ersparnis, nur aus der Testdauer heraus).

## Offen, nicht in diesem PR

- Aufbau des Test-Servers (`setup()`) unter Last des CI-Runners: Ursache der intake-Ausreißer (23 s, 30 s), lokal 0,2 s. Nicht reproduziert und nicht behoben; ein eigenes Ticket, falls die Ausreißer wiederkommen.

- Viele Testdateien heben das Limit per `vi.setConfig({ testTimeout: 30_000 … 120_000 })` an (z. B. `auth-local.test.ts` 120 s, 60 s in rund 40 Dateien).
- `startup.test.ts`, `import-upload.test.ts` und `learning-api.test.ts` lagen in früheren Messungen unter Last bei 3 bis 3,4 s; in der Messung der ganzen Suite ohne Last bei höchstens 2,8 s (siehe Tabelle).
- Echte `sleep`/`setTimeout`-Wartezeiten (< 1 s) in `pause.test.ts`, `schedule-hours.test.ts`, `pull-requests.test.ts`, `events.test.ts`, `analyzer-api.test.ts`.
- `intake.test.ts`: `sleep(5)` als Zeitabstand für Zeitstempel (nicht laufzeitabhängig).
