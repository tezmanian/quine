# Agent-Anbindung

- Claude Code: `claude -p "<prompt>" --output-format stream-json` mit MCP-Konfiguration der Factory; Freigabe-Werkzeug als Berechtigungsabfrage. Genaue Flags vor der Umsetzung mit `claude --help` der installierten Version prüfen.
- Weitere Agents ab Phase 3 über ACP oder eigene Adapter. Ein Agent gilt erst als unterstützt, wenn ein echter Lauf dokumentiert ist.
- Abo-Limits: Adapter meldet `usage.limitHit`; Scheduler pausiert oder weicht aus.
