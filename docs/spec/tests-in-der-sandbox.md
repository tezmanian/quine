# Tests in der Sandbox (`/tmp` mit exec)

Die Sandbox hängt `/tmp` und das Home-tmpfs mit `exec,nosuid` ein (Docker nimmt sonst `noexec`): npx, esbuild, vitest-Worker und Test-Fakes können dort starten. Kein Rechtegewinn: `nosuid`, cap-drop ALL, no-new-privileges, Netz nur über den Proxy. Auf Hosts oder älteren Containern mit `noexec` bleibt der Rückfall `testBase()`; Reviewer versuchen ohne Testergebnis und Abhängigkeiten keine eigenen Tests.

Auf Hosts oder älteren Containern, auf denen `/tmp` ein tmpfs ohne `exec` ist, bleibt der Rückfall: Tests, die ausführbare Git-Hooks anlegen (Worker: `push.test.ts` u. a.), prüfen deshalb einmal je Basisordner (`execTmpBase` in `apps/worker/test/stack.ts`, Probeskript mit Shebang), ob `os.tmpdir()` Ausführung erlaubt. Bei `EACCES`/`EPERM` legt `tempDir()` seine Ordner unter `<git-common-dir>/quine-test-tmp` an (liegt nie im Diff). Die Aussage der Tests bleibt gleich, es gibt kein `skip`. Die Umgehung über `TMPDIR` in `checks.command` ist nicht mehr nötig.

## Laufzeit der Server-Tests

Kein einzelner Test in `apps/server` braucht allein mehr als 5 s (`slowTestThreshold: 5000` in `apps/server/vitest.config.ts` meldet Ausreißer im Log); das Zeitlimit bleibt bei 20 s. Zeitabhängige Tests warten nicht in Echtzeit, sondern laufen über eine Test-Uhr: die MCP-App nimmt die Uhr des Ratenfensters als zweiten Parameter (`createMcpApp(quine, now)`, Standard `Date.now`; `mcpSetup(options, enabled, now)`), der Server als `now` in `setup({ now })`, und Zeiten der Storage-Plugins (Wiederholungs-Fristen von Jobs) über `vi.useFakeTimers({ toFake: ["Date"] })` mit `vi.advanceTimersByTime`. Lange Folgen gleichartiger Läufe werden im Zustand vorbereitet statt komplett durchgespielt.
