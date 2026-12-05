Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/worker` an.

- Läuft dort, wo die Agent-CLIs angemeldet sind. Hat keinen Datenbankzugang, nur die Worker-API des Servers (URL + Token aus Umgebungsvariablen).
- Schleife: Job holen → Sandbox erstellen → Agent-Adapter starten → Ereignisse an den Server streamen → Ergebnis melden → Sandbox aufräumen (auch bei Fehlern).
- Bei Abbruch durch den Server `cancel` am Adapter aufrufen.
- Lädt nur Agent- und Sandbox-Plugins.

Tests: Ende-zu-Ende mit einem Fake-Agent-Plugin und einer Fake-Sandbox gegen einen Test-Server.
