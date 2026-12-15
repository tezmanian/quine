# @quine/plugin-chat-telegram

Aufgaben aus **Telegram** (Entscheidung 0042, Baustein A): Der Bot fragt die Telegram Bot API per **long polling** ab (`getUpdates`), braucht also **keine öffentliche Adresse**. Erweiterungspunkt `trigger`, Kennung `chat-telegram`, Dienst `telegram`. **Standard: aus** – das Plugin fragt nur ab, solange in mindestens einem Projekt `chat.enabled` an ist.

## Einrichtung

1. Bei [@BotFather](https://t.me/BotFather) einen Bot anlegen; Namen und Token notieren. Für Gruppen den Datenschutzmodus (Privacy Mode) eingeschaltet lassen: Der Bot sieht dann nur Befehle, Erwähnungen und Antworten auf seine Nachrichten.
2. Token als Secret `TELEGRAM_BOT_TOKEN` setzen (`QUINE_DATA_DIR/.env`). Das Plugin liest es erst bei einem Aufruf, nie beim Laden; es steht nur im Pfad der Anfrage und nie in einer Meldung oder einem Log.
3. Den Bot in die Gruppe einladen. Die Chat-ID der Gruppe (negative Zahl, bei Supergruppen `-100…`) steht in `getUpdates` oder im Link der Gruppe.
4. In Quine im Projekt: `chat.enabled` an und die Gruppe unter `chat.channels` eintragen (`telegram:-1001234567890`, ein Kanal je Zeile). Direktnachrichten nur mit `chat.directMessages`.
5. **Konto binden:** In Quine über die API einen Einmalcode anfordern (`POST /api/chat/bind-code` mit `{ "service": "telegram" }`, 10 Minuten gültig) und dem Bot als **Direktnachricht** schicken (`ABCD-EFGH`). Erst danach darf dieses Telegram-Konto etwas auslösen; es gelten die Rechte des Quine-Benutzers im Projekt. Den Code danach aus dem Chat löschen.

Rechte laut Manifest: Netzwerk nur `api.telegram.org`, Secret nur `TELEGRAM_BOT_TOKEN`.

## Benutzung

- Neue Aufgabe: `@quine <Text>` oder `/quine neu <Text>` im freigeschalteten Kanal. Quine antwortet mit dem Link; dieser Thread (Antworten auf Quines Nachrichten) gehört zur Aufgabe.
- Rückfragen: als Antwort auf die Nachricht von Quine mit `1: …` je Frage oder als freier Text.
- Plan: `freigeben` (optional mit Hinweis) oder `ablehnen <Grund>` als Antwort, oder die Buttons unter der Nachricht (Ablehnen ohne Grund fragt nach dem Grund).
- Es gibt keinen Befehl für Merge, Push oder Einstellungen.

## Konfiguration (`plugins.json`, ohne Secrets)

| Schlüssel | Standard | Bedeutung |
| --- | --- | --- |
| `pollTimeoutSeconds` | 25 | Wartezeit einer Abfrage (1 bis 50 s) |
| `maxBackoffSeconds` | 60 | längste Pause nach einem Fehler (1, 2, 4 … s); bei 429 gilt `retry_after` |
| `notifyChatId` | leer | Chat für allgemeine Benachrichtigungen (`Notifier`); leer: keine |

## Verhalten

- **Offset:** Ein Update wird bei Telegram erst bestätigt, wenn der Server es ohne Fehler verarbeitet hat; sonst kommt es erneut (übersprungen wird es erst nach mindestens 10 Versuchen und frühestens eine Stunde nach dem ersten Fehlschlag). Der Server verarbeitet jedes Ereignis höchstens einmal.
- **Nur Text:** Andere Nachrichtenarten (Bilder, Sprache), Kanalbeiträge und anonyme Gruppenadmins werden ignoriert. Texte werden nie als Formatierung gesendet (kein `parse_mode`).
- **`listReplies`:** Telegram kennt keine Abfrage des Verlaufs; es gibt nur die Nachrichten, die das Polling seit dem Start gesehen hat (höchstens 500).
- **Fehler:** Antworten der API gelten als Daten (erste Zeile, gekürzt). Ein ungültiges Token führt zu genau einer Fehlermeldung im Log und langen Pausen.

Typen der Gesprächs-Erweiterung: `apps/server/src/chat-extensions.ts` (außerhalb des SDK). Tests: `pnpm --filter @quine/plugin-chat-telegram test`.
