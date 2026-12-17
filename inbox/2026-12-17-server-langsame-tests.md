# Server-Tests: Stand nach der Beschleunigung

## Top 10 vorher/nachher

Die Gesamtsuite (~186 Dateien) ließ sich in der Sandbox nicht in der Frist von 25 min messen (der Lauf brach ohne Bericht ab); die volle Suite prüft die CI. Gemessen wurde deshalb nur `test/intake.test.ts` als geänderte Datei (JSON-Reporter, ohne Last).

| Test | vorher | nachher |
| --- | --- | --- |
| `worker-assignment.test.ts` (echtes `sleep(5_400)`, zwei Tests) | je > 5 s (Messung ohne Last, vor 54671a6) | Fake-`Date`, unter 1 s |
| `roles.test.ts` | 4,3 s | je Rolle geteilt (0c52a55) |
| `conflicts.test.ts` „nach 6 Läufen“ | 34 s unter Last (CI, 17.12.) | 2 statt 6 Läufe im Zustand vorbereitet |
| `mcp.test.ts` „Fenster ist konfigurierbar“ | 12 s unter Last, Wanduhr-Fenster | Test-Uhr |
| `intake.test.ts` „Web-Pause bleibt trotz fehlendem Label“ | 30 s unter Last | 0,37 s ohne Last |
| `intake.test.ts` „gefälschter Markierungs-Kommentar …“ | 23 s unter Last | 0,34 s ohne Last |
| `intake.test.ts` Poll-Timer-Test (`sleep(120)` + `sleep(80)`) | ≥ 200 ms Wartezeit, abhängig von Runner-Tempo | 0,73 s, gefälschte Intervall-Timer |

Langsamste Tests in `intake.test.ts` nachher (ohne Last): 3,6 s („Sonderfälle höchstens 50 listBlockers-Aufrufe“), 2,9 s („neue Issues legen je Issue genau eine Aufgabe an“), danach alle unter 1,5 s. Die Vorher-Zahlen stammen aus der CI-Meldung und früheren Messungen; sie wurden nicht neu erhoben.

## Umgesetzt

- Der Poll-Timer-Test in `intake.test.ts` nutzt `vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })`, spult Ticks vor und wartet je Tick auf die Abfrage; Datenbank und I/O bleiben echt. Dieselben Aussagen: mindestens zwei Abfragen, nach `stop()` keine mehr, `intakePollMs: 0` startet keinen Timer.
- Die zwei intake-Ausreißer („gefälschter Markierungs-Kommentar“, „Web-Pause“) sind allein unter 0,4 s. Das Laden der Plugins ist bereits je Prozess geteilt; was übrig bleibt, sind Datenbank und Planlauf je Test. Ein geteilter Aufbau würde die Tests koppeln (die Helfer `setLabels`/`setEvents`/`ID` sind auf Issue 1 festgelegt). Das wurde nicht umgebaut; die Ursache der 23–30 s war die Last des Runners, nicht ein einzelner Schritt.

## Offen, nicht in diesem PR

- Viele Testdateien heben das Limit per `vi.setConfig({ testTimeout: 30_000 … 120_000 })` an (z. B. `auth-local.test.ts` 120 s, 60 s in rund 40 Dateien). Das umgeht die 20 s der Config; nach Entfernen prüfen, ob die Tests unter Last halten.
- `import-upload.test.ts` (3,3 s), `startup.test.ts` (3,4 s), `learning-api.test.ts` (3,3 s), `app-quality.test.ts` (3 s) liegen zwischen 3 und 4 s.
- Echte `sleep`/`setTimeout`-Wartezeiten (< 1 s) in `pause.test.ts`, `schedule-hours.test.ts`, `pull-requests.test.ts`, `events.test.ts`, `analyzer-api.test.ts`: auf Test-Uhr umstellen.
- `intake.test.ts`: `sleep(5)` als Zeitabstand für Zeitstempel (nicht laufzeitabhängig).
