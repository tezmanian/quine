# @quine/plugin-chat-teams

Microsoft Teams über das Bot Framework (Entscheidung 0042, Baustein D). **Teilstand ohne Netzzugang nach innen:** Das Bot Framework liefert Aktivitäten per HTTPS-POST an eine öffentliche Adresse; das Plugin lauscht nirgends. Offen ist die Wahl zwischen öffentlicher Adresse des Servers und Relay (`inbox/2026-12-15-chat-teams-oeffentliche-adresse.md`).

Was es kann: `TeamsChat.ingest(activity, authorization)` prüft das Bearer-Token (RS256, Aussteller, Audience = App-ID, Ablauf, `serviceurl`, Endorsement des Schlüssels für `msteams`), vorab Kanal `msteams` und erlaubte `serviceUrl`-Hosts sowie den Mandanten und übersetzt die Aktivität in ein `ChatInbound`; Antworten gehen über den Bot Connector (Text oder Adaptive Card mit Buttons `approve`/`reject`).

- Secrets: `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` (nie in der Konfiguration).
- Konfiguration: `tenantId` (Pflicht; leer verwirft alles), `notifyConversationRef`.
- Kanal in `chat.channels`: `teams:<konversations-id>`, `:` durch `_` ersetzt, ohne Thread-Anhang (`;messageid=…`).
- Das App-Token geht nur an `smba.trafficmanager.net` (`serviceUrl` stammt aus der Aktivität und wird geprüft).
- Standard aus; ohne Empfänger (`onMessage`) und ohne Eingangsroute passiert nichts.
