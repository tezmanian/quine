# Server-Tests: Rest nach der Beschleunigung

Messung (ohne Last, vorher): nur zwei Tests über 5 s (beide `worker-assignment.test.ts`, echte `sleep(5_400)`); behoben mit Fake-`Date`. `roles.test.ts` (4,3 s) ist je Rolle geteilt, die vier genannten Ausreißer waren nur unter Last langsam (je < 1 s allein); `conflicts` spielt nur noch 2 statt 6 Läufe.

Offen, nicht in diesem PR:
- Viele Testdateien heben das Limit per `vi.setConfig({ testTimeout: 30_000 … 120_000 })` an (z. B. `auth-local.test.ts` 120 s, 60 s in rund 40 Dateien). Das umgeht die 20 s der Config; nach Entfernen prüfen, ob die Tests unter Last halten.
- `import-upload.test.ts` (12 MB, 3,3 s), `startup.test.ts` (3,4 s), `learning-api.test.ts` (3,3 s), `app-quality.test.ts` (3 s) liegen zwischen 3 und 4 s und sind unter Last Kandidaten.
- Echte `sleep`/`setTimeout`-Wartezeiten (< 1 s) in `pause.test.ts`, `schedule-hours.test.ts`, `pull-requests.test.ts`, `events.test.ts`, `analyzer-api.test.ts`: auf Test-Uhr umstellen.
- `intake.test.ts`: Der Poll-Timer-Test läuft jetzt mit gefälschten Intervall-Timern. Übrig sind `sleep(5)` (Zeilen ~1610, ~1903) als Zeitabstand für Zeitstempel; die sind nicht laufzeitabhängig, könnten aber auf eine Test-Uhr.
