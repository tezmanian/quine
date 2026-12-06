Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0005, 0006, 0007 und 0009). Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/worker` an.

- Läuft dort, wo die Agent-CLIs angemeldet sind. Hat keinen Datenbankzugang, nur die Worker-API des Servers (URL + Token aus Umgebungsvariablen).
- Schleife: Job holen → Sandbox erstellen → Agent-Adapter starten → Ereignisse an den Server streamen → Ergebnis melden → Sandbox aufräumen (auch bei Fehlern).
- Bei Abbruch durch den Server `cancel` am Adapter aufrufen.
- Lädt nur Agent- und Sandbox-Plugins.

- Jeder Aufruf von `POST /worker/runs/:id/events` trägt die Header `X-Quine-Job-Id` und `X-Quine-Lock-Token`. Antwortet der Server mit 409, bricht der Worker den Lauf ab (`AgentAdapter.cancel`) und räumt auf.
- In langen stillen Phasen ruft der Worker `POST /worker/jobs/:id/heartbeat` (spätestens nach der halben Sperrdauer).

- Beim Start: verwaiste Sandboxes über `list()` finden und mit `destroy()` entfernen (Entscheidung 0007, Punkt 7). Einmal mit einer kurzlebigen Sandbox `claude --version` prüfen; passt die Version nicht zur Konfiguration `imageVersion` des Agent-Plugins, startet der Worker nicht (Entscheidung 0009, Punkt 5).
- `networkAllow` für die Sandbox aus `PluginHost.permissionsOf(<agent-plugin>)` (Entscheidung 0007).
- Ereignisse aus `run()` ohne Verzögerung weiterreichen. `usage` mit `limitHit`: zuerst an den Server senden, danach für den alten Job **kein** `fail` (der Server hat ihn schon abgeschlossen; 409 wäre die Folge). Antwortet der Server auf Ereignisse mit `cancel: true` oder 409: `adapter.cancel(runId)`.
- Nach erfolgreichem Lauf: `git status --porcelain` im Klon auswerten und die geänderten Dateien als `file_change` melden (Entscheidung 0009, Punkt 6). Git-Befehle des Workers auf dem Klon immer mit `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (Entscheidung 0007, Punkt 6).

Plugin-Anpassung in derselben Runde (Entscheidung 0009, Punkt 5): `plugins/agent-claude-code` bekommt die Konfiguration `imageVersion` (Standard `2.1.330`); `detect()` meldet `installed: true` mit dieser Version, wenn das Secret gesetzt ist, unabhängig davon, ob `claude` auf dem Rechner des Workers liegt.

Server-Anpassung in derselben Runde (Entscheidung 0006): `POST /worker/runs/:id/events` verlangt beide Header (fehlen → 400), verlängert die Sperre mit dem Token des Workers über `jobs.extend` (falscher Token → 409). `?jobId=` entfällt; der Zwischenspeicher `Lauf → Job` ist nur noch Beschleunigung. ARCHITECTURE.md anpassen.

Tests: Ende-zu-Ende mit einem Fake-Agent-Plugin und einer Fake-Sandbox gegen einen Test-Server.
