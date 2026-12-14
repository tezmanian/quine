# Entscheidung 0042: Aufgaben aus Chat-Diensten (Slack, Teams, Discord, Telegram, Matrix)

Stand: 2026-12-12 · **freigegeben durch den Betreiber (13.12.2026, 18:50)**. Anlass: Gespräch am 12.12. (Vorbild Factory: Aufgaben aus Slack und Teams). Der Betreiber und sein Team sollen Quine aus einem Chat-Dienst heraus Aufgaben geben, Rückfragen beantworten und Pläne freigeben können. Standardmäßig aus.

## Ausgangslage

- Das SDK kennt `TriggerSource` (eingehend: Titel, Text, Projekt → Aufgabe) und `Notifier` (ausgehend: Titel, Text, Link). Ein Gespräch in einem Thread (Rückfrage → Antwort → Plan → Freigabe) kann keins von beiden abbilden.
- Benachrichtigungen per Webhook, ntfy und E-Mail gibt es mit #295; Rückfragen und Freigaben laufen heute im Ticket oder in der Web-UI.
- Rechte (0038) hängen an Benutzern; Ticket-Logins sind an Benutzer gebunden (#289).

## Entscheidung

### 1. Ein Chat-Plugin je Dienst

Neue Plugins `chat-slack`, `chat-teams`, `chat-discord`, `chat-telegram`, `chat-matrix` (Reihenfolge siehe Bausteine). Jedes Plugin setzt `TriggerSource` und `Notifier` um und zusätzlich eine **Gesprächs-Erweiterung** außerhalb des SDK (Muster wie #385): `reply(threadRef, text)`, `listReplies(threadRef, since)`, `capabilities()` (Threads, Buttons, Bearbeiten, Dateien). `packages/plugin-sdk/src/index.ts` bleibt in dieser Entscheidung unverändert; ein SDK-Vorschlag kommt nach dem zweiten Plugin in `inbox/`.

### 2. Ablauf

- **Aufgabe anlegen:** Erwähnung (`@quine …`) oder Befehl (`/quine neu …`) in einem freigeschalteten Kanal. Quine legt die Aufgabe im Projekt des Kanals an (Zuordnung Kanal → Projekt in den Projekteinstellungen) und – wenn das Projekt einen Tracker hat – **zusätzlich ein Ticket** (über #385), damit der Tracker die Quelle der Wahrheit bleibt. Ohne Tracker: Aufgabe mit `source.kind = chat`.
- **Thread = Aufgabe:** Rückfragen des Planers, der Plan (Kurzfassung + Link), Status und Ergebnis gehen als Antworten in den Thread. Antworten im Thread zählen wie Antworten im Ticket (Format „1: …“).
- **Freigabe:** `freigeben` / `ablehnen <Grund>` im Thread oder per Button, wo der Dienst Buttons kann. Rechte wie bei der Freigabe per Label.
- Kein Merge, kein Push und keine Einstellungen aus dem Chat.

### 3. Konten und Rechte

- Chat-Konten werden wie Ticket-Logins an Quine-Benutzer gebunden (Profil: „Chat-Konten“, Bestätigung per Einmalcode, den Quine im Chat schickt). Nicht gebundene Konten dürfen nichts auslösen; Quine antwortet höchstens mit einem Hinweis.
- Je Projekt eine Liste freigeschalteter Kanäle; Direktnachrichten nur, wenn eingeschaltet.

### 4. Sicherheit

- Chat-Text ist Fremdtext: als Daten an den Planer, gekürzt, entschärft; keine `/quine`-Befehle aus Agent-Ausgaben.
- Zugangsdaten der Bots (Tokens, Signing Secrets) nur als Geheimnisse (Tresor 0037). Eingehende Ereignisse werden geprüft (Signatur bei Slack/Teams/Discord, geheimes Pfad-Token bei Telegram-Webhooks); wo möglich Abfrage statt öffentlichem Webhook (Telegram long polling, Matrix sync, Discord Gateway, Slack Socket Mode).
- Nachrichten enthalten keine Logs, Diffs oder Geheimnisse, nur Kurzfassung und Link.
- Audit-Log (#369) für jede Aktion aus dem Chat.

### 5. Einstellungen

`chat.enabled` je Projekt (Standard **aus**), Kanal-Zuordnung, Direktnachrichten an/aus, welche Ereignisse in den Thread gehen.

## Bausteine

- **A** Gesprächs-Erweiterung im Server (Thread ↔ Aufgabe, Antworten zählen, Freigabe), Kontobindung, Einstellungen, Audit; erstes Plugin **Telegram** (einfachste API, long polling, ohne öffentliche Adresse).
- **B** Discord (Gateway, Buttons).
- **C** Slack (Socket Mode, Buttons).
- **D** Microsoft Teams (Bot Framework; braucht öffentliche Adresse oder Relay – vorher prüfen).
- **E** Matrix (sync).
- **F** Web-UI: Chat-Konten im Profil, Kanäle je Projekt.

## Offene Punkte für den Betreiber

1. Mit welchem Dienst anfangen (Vorschlag Telegram, weil ohne öffentliche Adresse)? – *Annahme für die Umsetzung (#432): Telegram.*
2. Soll eine Aufgabe aus dem Chat immer auch ein Ticket im Tracker anlegen (Vorschlag ja, wenn vorhanden)? – *Annahme für die Umsetzung (#432): ja.*

## Nicht Teil dieser Entscheidung

- Sprachnachrichten, Bilder als Eingabe.
- Freies Gespräch mit dem Agenten im Chat (nur Aufgaben, Rückfragen, Freigaben).
