# @quine/plugin-chat-matrix

Aufgaben aus **Matrix** (Entscheidung 0042, Baustein E): Ein Bot-Konto fragt die Client-Server-API per **`/sync`** (long polling) ab, braucht also **keine öffentliche Adresse**. Erweiterungspunkt `trigger`, Kennung `chat-matrix`, Dienst `matrix`. **Standard: aus** – das Plugin fragt nur ab, solange in mindestens einem Projekt `chat.enabled` an ist und `homeserverUrl` gesetzt ist.

## Einrichtung

1. Auf dem Homeserver ein eigenes **Bot-Konto** anlegen (kein persönliches Konto) und ein Zugangs-Token besorgen (z. B. Anmeldung mit Element und „Alle Einstellungen → Hilfe & Über → Zugangs-Token“ oder `POST /_matrix/client/v3/login`). Das Token gilt wie ein Passwort.
2. Token als Secret `MATRIX_ACCESS_TOKEN` setzen (`QUINE_DATA_DIR/.env`, in der Compose-Datei durchgereicht). Das Plugin liest es erst bei einem Aufruf, nie beim Laden; es steht nur im Header `Authorization` und nie in einer Meldung oder einem Log.
3. In `plugins.json` den Homeserver eintragen (`homeserverUrl`, z. B. `https://matrix.example.org`; https, http nur für localhost). Der Host dieser Adresse ist die Netzfreigabe des Plugins (`permissions.network` bleibt leer, wie bei `scm-gitea`); nur Admins setzen sie.
4. **Einladung:** Das Plugin nimmt Einladungen **nie automatisch an** – es kennt die freigeschalteten Kanäle nicht und soll sich nicht selbst in Räume einladen lassen. Den Raum lädt der Betreiber ein und nimmt die Einladung mit dem Bot-Konto selbst an (z. B. in Element).
5. In Quine im Projekt: `chat.enabled` an und den Raum unter `chat.channels` eintragen (`matrix:!abc:example.org`, die Raum-ID steht in den Raumeinstellungen unter „Erweitert“; ein Kanal je Zeile). Direktnachrichten nur mit `chat.directMessages`.
6. **Konto binden:** In Quine über die API einen Einmalcode anfordern (`POST /api/chat/bind-code` mit `{ "service": "matrix" }`, 10 Minuten gültig) und dem Bot als **Direktnachricht** schicken (`ABCD-EFGH`). Das Matrix-Konto (`@name:server`) gilt danach als dieser Quine-Benutzer; es gelten dessen Rechte im Projekt. Den Code danach aus dem Chat löschen.

## Benutzung

- Neue Aufgabe: `@quine <Text>` oder `/quine neu <Text>` im freigeschalteten Raum; auch der Anzeigename oder die Matrix-ID des Bots am Anfang (`Quine: …`) gilt als `@quine`. Quine antwortet mit dem Link; dieser Thread (Antworten auf Quines Nachrichten) gehört zur Aufgabe.
- Rückfragen: als Antwort auf die Nachricht von Quine mit `1: …` je Frage oder als freier Text.
- Plan: **nur per Wort** – `freigeben` (optional mit Hinweis) oder `ablehnen <Grund>` als Antwort auf die Plan-Nachricht. Matrix kennt in der Standard-API keine Buttons.
- Es gibt keinen Befehl für Merge, Push oder Einstellungen.

## Konfiguration (`plugins.json`, ohne Secrets)

| Schlüssel | Standard | Bedeutung |
| --- | --- | --- |
| `homeserverUrl` | leer | Adresse des Homeservers; leer: nicht eingerichtet, es wird nichts abgefragt |
| `syncTimeoutSeconds` | 30 | Wartezeit einer Abfrage (1 bis 60 s) |
| `maxBackoffSeconds` | 60 | längste Pause nach einem Fehler (1, 2, 4 … s); bei `M_LIMIT_EXCEEDED` gilt `retry_after_ms` |
| `botUserId` | leer | Matrix-ID des Bots; leer: per `/account/whoami` |
| `notifyRoomId` | leer | Raum-ID für allgemeine Benachrichtigungen (`Notifier`); leer: keine |

## Verhalten

- **Erster Abruf ohne Verlauf:** Die erste Synchronisation nach dem Start liefert nur den Ausgangspunkt (`next_batch`); Nachrichten aus der Zeit davor lösen nichts aus.
- **`next_batch`:** rückt erst vor, wenn der Server alle Ereignisse der Antwort ohne Fehler verarbeitet hat; sonst kommt die Antwort erneut (verarbeitet wird jede Ereignis-ID höchstens einmal; übersprungen wird ein Ereignis erst nach mindestens 10 Versuchen und frühestens eine Stunde nach dem ersten Fehlschlag). Nach einem Neustart des Servers beginnt wieder ein erster Abruf: Nachrichten, die während des Ausfalls kamen, werden nicht nachgeholt.
- **Verschlüsselte Räume (E2EE) werden nicht unterstützt** (kein Olm/Megolm): Nachrichten dort sind für das Bot-Konto nicht lesbar und kommen nicht an. Für Quine einen unverschlüsselten Raum verwenden.
- **Nur Text:** Antworten gehen als reiner Text (`m.text`, kein `formatted_body`) als Reply (`m.in_reply_to`). Bearbeitungen, Bilder, Dateien und andere Nachrichtenarten werden ignoriert; `m.notice` und eigene Nachrichten gelten als Bots und lösen nie etwas aus.
- **Direktnachricht:** Raum aus `m.direct` des Bot-Kontos (die Mitgliederzahl zählt nicht: ein Projektraum mit zwei Mitgliedern bleibt ein Kanal).
- **`listReplies`:** Das Plugin hält keinen Verlauf; es gibt nur die Nachrichten, die `/sync` seit dem Start gesehen hat (höchstens 500).
- **Fehler:** Antworten des Homeservers gelten als Daten (erste Zeile, gekürzt). Ein ungültiges Token (401, `M_UNKNOWN_TOKEN`) führt zu genau einer Fehlermeldung im Log und langen Pausen.

Typen der Gesprächs-Erweiterung: `apps/server/src/chat-extensions.ts` (außerhalb des SDK). Tests: `pnpm --filter @quine/plugin-chat-matrix test`.
