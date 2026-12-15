# @quine/plugin-chat-discord

Aufgaben aus **Discord** (Entscheidung 0042, Baustein B): Der Bot hält eine Verbindung zum **Discord Gateway** (WebSocket, API v10), braucht also **keine öffentliche Adresse**. Erweiterungspunkt `trigger`, Kennung `chat-discord`, Dienst `discord`. **Standard: aus** – das Plugin verbindet sich und sendet nur, solange in mindestens einem Projekt `chat.enabled` an ist.

## Einrichtung

1. Im [Developer Portal](https://discord.com/developers/applications) eine Anwendung mit Bot anlegen. Unter „Bot“ den **Message Content Intent** einschalten (privilegiert; ab 100 Servern prüft Discord die Anwendung). Ohne ihn sieht der Bot nur Erwähnungen, Direktnachrichten und Antworten auf seine Nachrichten; das Gateway meldet es mit dem Close-Code 4014, Quine schreibt dann genau eine Fehlermeldung ins Log.
2. Bot-Token als Secret `DISCORD_BOT_TOKEN` setzen (`QUINE_DATA_DIR/.env`). Das Plugin liest es erst bei einem Aufruf, nie beim Laden; es steht nur im Header der Anfrage bzw. im Identify und nie in einer Meldung oder einem Log.
3. Den Bot mit den Rechten „Nachrichten lesen/senden“ und „Nachrichtenverlauf lesen“ auf den Server einladen (OAuth2-URL mit Scope `bot`).
4. In Quine im Projekt: `chat.enabled` an und den Kanal unter `chat.channels` eintragen (`discord:<kanal-id>`, Entwicklermodus in Discord einschalten, Rechtsklick auf den Kanal → „Kanal-ID kopieren“; ein Kanal je Zeile). Direktnachrichten nur mit `chat.directMessages`.
5. **Konto binden:** In Quine über die API einen Einmalcode anfordern (`POST /api/chat/bind-code` mit `{ "service": "discord" }`, 10 Minuten gültig) und dem Bot als **Direktnachricht** schicken (`ABCD-EFGH`). Erst danach darf dieses Discord-Konto etwas auslösen; es gelten die Rechte des Quine-Benutzers im Projekt. Den Code danach aus dem Chat löschen.

Rechte laut Manifest: Netzwerk `discord.com`, `gateway.discord.gg` und `*.discord.gg` (Adresse zum Fortsetzen der Sitzung; das Plugin verbindet sich nur mit `wss://…discord.gg`), Secret nur `DISCORD_BOT_TOKEN`.

## Benutzung

- Neue Aufgabe: `@quine <Text>` oder `/quine neu <Text>`; eine Erwähnung des Bots (`@Bot …`) am Anfang gilt als `@quine`. Quine antwortet mit dem Link; dieser Thread (Antworten auf Quines Nachrichten) gehört zur Aufgabe.
- Rückfragen: als Antwort auf die Nachricht von Quine mit `1: …` je Frage oder als freier Text.
- Plan: `freigeben` (optional mit Hinweis) oder `ablehnen <Grund>` als Antwort, oder die Buttons **Freigeben**/**Ablehnen** unter der Nachricht.
- Es gibt keinen Befehl für Merge, Push oder Einstellungen.

## Konfiguration (`plugins.json`, ohne Secrets)

| Schlüssel | Standard | Bedeutung |
| --- | --- | --- |
| `maxBackoffSeconds` | 60 | längste Pause vor einer neuen Verbindung (1, 2, 4 … s); bei 429 der REST-API gilt `Retry-After` |
| `notifyChannelId` | leer | Kanal für allgemeine Benachrichtigungen (`Notifier`); leer: keine |

## Verhalten

- **Gateway:** Hello → Heartbeat (mit Jitter, ausbleibendes ACK = Verbindung tot) → Identify (Intents `GUILDS`, `GUILD_MESSAGES`, `DIRECT_MESSAGES`, `MESSAGE_CONTENT`) oder Resume mit Sitzung und Sequenz. Bei Opcode 7/9 und Abbruch Reconnect mit Backoff. Fatale Close-Codes (4004 Token, 4010–4014 Shard/Version/Intents) führen zu einer Fehlermeldung und einer langen Pause (10 Minuten) statt einer Schleife.
- **Wiederholung bei Serverfehlern:** Das Gateway kennt keine Bestätigung. Scheitert die Verarbeitung im Server, wiederholt das Plugin dasselbe Ereignis (gleiche Kennung; der Server verarbeitet jede Kennung höchstens einmal erfolgreich) mit Backoff, jeder Fehlversuch steht im Log. Übersprungen wird es erst nach mindestens 10 Versuchen und frühestens eine Stunde nach dem ersten Fehlschlag; bis dahin warten spätere Ereignisse (höchstens 1000). Ein Neustart des Plugins verwirft wartende Ereignisse.
- **Buttons:** Message Components mit `custom_id` `qn:approve`/`qn:reject`. Die Interaktion wird sofort mit „Deferred Update“ beantwortet (Frist 3 s), unabhängig von der Verarbeitung; scheitert diese, meldet der Server es im Thread.
- **Nur Text:** Webhook-Nachrichten, Nachrichten ohne Text und Absender werden ignoriert; Bots (auch Quine selbst) kommen mit `bot: true` an und lösen nie etwas aus. Gesendet wird reiner Text mit leeren `allowed_mentions` (nichts pingt), höchstens 2000 Zeichen. Ids sind Zeichenketten.
- **`listReplies`:** Das Gateway kennt keine Abfrage des Verlaufs; es gibt nur die Nachrichten, die seit dem Start gesehen wurden (höchstens 500).
- **Fehler:** Antworten der API gelten als Daten (erste Zeile, gekürzt).

Typen der Gesprächs-Erweiterung: `apps/server/src/chat-extensions.ts` (außerhalb des SDK). Tests: `pnpm --filter @quine/plugin-chat-discord test`.
