Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0005 und 0006). Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/worker` an.

- Läuft dort, wo die Agent-CLIs angemeldet sind. Hat keinen Datenbankzugang, nur die Worker-API des Servers (URL + Token aus Umgebungsvariablen).
- Schleife: Job holen → Sandbox erstellen → Agent-Adapter starten → Ereignisse an den Server streamen → Ergebnis melden → Sandbox aufräumen (auch bei Fehlern).
- Bei Abbruch durch den Server `cancel` am Adapter aufrufen.
- Lädt nur Agent- und Sandbox-Plugins.

- Jeder Aufruf von `POST /worker/runs/:id/events` trägt die Header `X-Quine-Job-Id` und `X-Quine-Lock-Token`. Antwortet der Server mit 409, bricht der Worker den Lauf ab (`AgentAdapter.cancel`) und räumt auf.
- In langen stillen Phasen ruft der Worker `POST /worker/jobs/:id/heartbeat` (spätestens nach der halben Sperrdauer).

Server-Anpassung in derselben Runde (Entscheidung 0006): `POST /worker/runs/:id/events` verlangt beide Header (fehlen → 400), verlängert die Sperre mit dem Token des Workers über `jobs.extend` (falscher Token → 409). `?jobId=` entfällt; der Zwischenspeicher `Lauf → Job` ist nur noch Beschleunigung. ARCHITECTURE.md anpassen.

Tests: Ende-zu-Ende mit einem Fake-Agent-Plugin und einer Fake-Sandbox gegen einen Test-Server.
