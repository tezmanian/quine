# chat-slack

Aufgaben aus Slack (Entscheidung 0042, Baustein C): Quine verbindet sich per **Socket Mode** (WebSocket, die App öffnet die Verbindung; keine öffentliche Adresse nötig), nimmt Aufgaben an, antwortet im Thread und holt Freigaben per Wort oder Button ein. Die Prüfung von Konten, Kanälen und Rechten ist Sache des Servers; **Standard: aus** (`chat.enabled` je Projekt).

## Slack-App einrichten

1. Unter <https://api.slack.com/apps> eine App „From scratch“ anlegen.
2. **Socket Mode** einschalten; dabei entsteht das **App-Token** (`xapp-…`, Scope `connections:write`) → `SLACK_APP_TOKEN`.
3. **OAuth & Permissions**, Bot Token Scopes: `app_mentions:read`, `chat:write`, `commands`, `channels:history`, `groups:history`, `im:history` (Verlauf in öffentlichen und privaten Kanälen sowie Direktnachrichten; `listReplies` liest ihn mit `conversations.replies`). App im Workspace installieren → **Bot-Token** (`xoxb-…`) → `SLACK_BOT_TOKEN`.
4. **Event Subscriptions** einschalten, Bot-Ereignisse abonnieren: `app_mention`, `message.channels`, `message.groups`, `message.im`.
5. **Interactivity & Shortcuts** einschalten (für die Buttons „Freigeben“/„Ablehnen“).
6. Optional **Slash Commands**: `/quine` (der Name ist frei; Quine liest `/quine neu <Text>`). Quine legt dafür eine Anker-Nachricht im Kanal an, deren Thread zur Aufgabe wird; der Bot muss dazu im Kanal sein.
7. Den Bot in die Kanäle einladen (`/invite @quine`), die Quine bedienen soll.

## Betrieb

- Secrets `SLACK_BOT_TOKEN` und `SLACK_APP_TOKEN` in `deploy/.env` (leer = Plugin ohne Zugang).
- Kanäle je Projekt in den Einstellungen („Chat“): `chat.channels` mit `slack:<Kanal-ID>`, z. B. `slack:C0123ABCDEF` (Kanal-ID: Kanal öffnen → Details). Konten binden wie bei Telegram: Einmalcode (`POST /api/chat/bind-code` mit `{ "service": "slack" }`) als Direktnachricht an den Bot.
- Konfiguration in `plugins.json`: `maxBackoffSeconds` (längste Pause vor einer neuen Verbindung, Standard 60) und `notifyChannelId` (Kanal für allgemeine Benachrichtigungen, leer: keine).
- Bekannte Grenzen: Slack stellt einen Umschlag erneut zu, wenn er nicht binnen etwa 3 Sekunden bestätigt wird, und verwirft ihn nach wenigen Wiederholungen. Der Server verarbeitet jedes Ereignis höchstens einmal. Die Verbindung nutzt den `WebSocket` von Node und beachtet keinen `HTTP(S)_PROXY`.

## Freigabe per Wort und Verbindungsüberwachung

- Slack nennt bei einer Antwort im Thread nur die Wurzel, nicht die Nachricht, auf die sie sich bezieht. Das Plugin setzt deshalb als Bezug die zuletzt gesendete Nachricht mit Buttons (die Plan-Nachricht) des Threads; nach einem Neustart liest es sie aus dem Verlauf (`conversations.replies`, braucht die `*:history`-Scopes). So gilt „freigeben“ und „ablehnen <Grund>“ als Antwort im Thread für den aktuellen Plan. Rangfolge des Bezugs: Plan-Nachricht → ohne Plan der Auslöser des Threads: die Wurzel, wenn sie selbst die Aufgabe angelegt hat, sonst die **erste** Antwort im Thread mit Anlege-Befehl (`@quine …`; der Server verknüpft genau diese mit der Aufgabe; nach einem Neustart aus dem Verlauf). Spätere `@quine …`-Antworten wie `@quine 1: ja` oder ein zweites `neu` ändern den Auslöser nicht → Wurzel des Threads. Eine Nachricht ist nie ihr eigener Bezug.
- Kommt nach dem `hello` fünf Minuten keine Nachricht von Slack (halboffene Verbindung), wird die Verbindung verworfen und sofort neu aufgebaut.
