# Externe MCP-Server (0037, Baustein A): offene Punkte

- **Testaufruf und SDK:** `AgentAdapter` hat keine Methode zum Auflisten von MCP-Werkzeugen. Umgesetzt ist `ClaudeCodeAdapter.listMcpTools(server, ws, redact?, timeoutMs?)`; der Worker erkennt sie per Duck-Typing (`apps/worker/src/mcp-test.ts`). Vorschlag: optionales `listMcpTools?` im SDK-Interface `AgentAdapter` (Änderung am SDK über 0037 §6 hinaus, deshalb nicht umgesetzt).
- **Marke `@read`:** `AgentTask.mcpServers[...].tools` ist eine Liste von Namen. Für den Modus `read` (nur `readOnlyHint`) benutzt der Worker die Marke `"@read"`; das Plugin löst sie per `tools/list` zu Laufbeginn auf (`READ_TOOLS_MARKER`). Ein eigenes Feld (z. B. `toolMode`) wäre sauberer, bräuchte aber eine weitere SDK-Änderung.
- **DNS-Rebinding / private Ziele hinter Namen:** Die Adressprüfung arbeitet auf Namensebene (auch IP-Schreibweisen). Ein öffentlicher Name, der im DNS auf eine private Adresse zeigt, lässt sich nur im Proxy der Sandbox (`plugins/sandbox-docker`) sperren; das ist hier nicht geändert. Nacharbeit nötig.
- **Ergebnis des Testaufrufs** liegt nur im Speicher des Servers (weg nach Neustart). Persistenz erst mit der Web-UI (Baustein B), falls gewünscht.
- **Verlauf:** Änderungen an Servern und Geheimnissen stehen nur als Log-Zeilen ohne Werte (Name, Projekt, Benutzer), nicht im Einstellungsverlauf.
- **Einmal-Abruf:** Der Server hält die Zuordnung Job → Server nur im Speicher. Startet der Server während eines Jobs neu, gibt `/worker/jobs/:id/mcp` nichts mehr ab; der Worker hat die Werte für die Dauer des Jobs im Speicher, ein neu übernommener Job holt sie neu.
- **Rechte:** Alle Routen verlangen `settings.manage` (Admin). Ein eigenes Recht für Projekt-Verwalter (`agents.configure`) folgt wie bei den Agenten.
- **Web-UI (Baustein B)** fehlt; Server und Geheimnisse sind nur per API pflegbar.
