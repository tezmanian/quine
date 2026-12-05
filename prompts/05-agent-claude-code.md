Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `plugins/agent-claude-code` an, das `AgentAdapter` erfüllt.

- Ruft die offizielle, unveränderte CLI `claude` im Headless-Modus mit JSON-Stream-Ausgabe auf. Flags vorher mit `claude --help` der installierten Version prüfen und im README des Plugins festhalten.
- Die Anmeldung kommt aus der vorhandenen CLI-Anmeldung (Abo). Das Plugin liest, speichert oder überträgt keine Zugangsdaten.
- Übergibt die MCP-Server aus `AgentTask.mcpServers` als MCP-Konfiguration und ein Freigabe-Werkzeug, das `approval_request`-Ereignisse erzeugt und auf die Entscheidung des Servers wartet.
- Übersetzt den Stream in `AgentEvent`s; erkennt Limit-Meldungen als `usage.limitHit` (mit `resetsAt`, falls angegeben).
- `detect()` meldet installiert/Version/`auth: "subscription"`, ohne Anmeldedaten zu lesen (z. B. über einen harmlosen CLI-Aufruf).
- `factory-plugin.json`: `extensionPoint: "agent"`, `spawn: ["claude"]`.

Tests: aufgezeichnete Beispiel-Streams (Fixtures) → erwartete Ereignisse, inklusive Fehler und Limit. Einen echten Lauf manuell durchführen und das Ergebnis in `plugins/agent-claude-code/VERIFIED.md` dokumentieren.
