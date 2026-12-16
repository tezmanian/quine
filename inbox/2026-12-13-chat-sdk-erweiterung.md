# Vorschlag: Gesprächs-Erweiterung und Löschen von Identitäten im Plugin-SDK

Stand: 2026-12-13. Betrifft `packages/plugin-sdk/src/index.ts`, das nicht geändert wurde. Bezug: Entscheidung 0042 (Aufgaben aus dem Chat), Baustein A.

## Stand

- `apps/server/src/chat-extensions.ts` definiert die Gesprächs-Erweiterung (`service`, `capabilities`, `reply`, `listReplies`, `onMessage`) und den Type-Guard `chatExtensions(provider)` außerhalb des SDK (Muster `trackerExtensions`). `plugins/chat-telegram` und (Baustein B) `plugins/chat-discord` setzen sie um. Wie in der Entscheidung vorgesehen, kommt der Vorschlag für die Aufnahme ins SDK nach dem zweiten Chat-Plugin; mit Discord ist es vorhanden, der Vorschlag unten gilt unverändert und das SDK bleibt ungeändert.
- Was das zweite Plugin zeigt: Der Dienst kennt entweder eine Bestätigung (Telegram-Offset) oder keine (Discord-Gateway); die Wiederholung bei Serverfehlern muss das Plugin dann selbst leisten (Warteschlange, gleiche Ereignis-Kennung). Das passt zu `onMessage(handler)`, das Fehler weitergibt; in einem `ChatProvider` sollte stehen, dass `handler` bei Fehlern wirft und das Plugin Wiederholung und Überspringen verantwortet. Buttons sind bei beiden Diensten `approve`/`reject`; `capabilities()` hat sich als ausreichend erwiesen.
- `TriggerSource.start(onTrigger)` kennt nur `projectId`, Titel und Text. Ein Chat-Plugin kennt keine Projekte und darf nichts auslösen, bevor der Server Konto, Kanal und Rechte geprüft hat; deshalb nutzt der Server `onMessage` und ruft `onTrigger` nie auf.
- `Repo<T>` (`StorageProvider.auth.identities`) hat kein `delete`. Gelöste Chat-Konten bekommen deshalb einen Grabstein im `subject` (`~unbound:<id>`; `chat-accounts.ts`).

## Vorschlag

1. Optional in `Notifier`/`TriggerSource` oder als eigenes Interface `ChatProvider` die Methoden aus `chat-extensions.ts` aufnehmen (`service: string`, `capabilities()`, `reply(threadRef, text, { buttons })`, `listReplies(threadRef, since)`, `onMessage(handler | undefined)`), mit den Typen `ChatCapabilities`, `ChatMessage`, `ChatInbound`.
2. `Repo<T>` um `delete?(id: Id): Promise<void>` erweitern (oder `AuthStore.identities` um `delete`), damit gelöste Bindungen wirklich verschwinden; danach entfällt der Grabstein.

## Erkenntnisse aus dem zweiten Plugin (chat-matrix, Baustein E)

- Die Schnittstelle trägt beide Dienste ohne Änderung: `ref` ist für den Server eine undurchsichtige Zeichenkette (Telegram `<chat>:<nachricht>`, Matrix `<raum>|<ereignis>`), `capabilities().buttons = false` genügt, damit der Server die Freigabe per Wort verlangt. Das SDK sollte `ref` ausdrücklich als undurchsichtig beschreiben.
- Kanäle sind `<dienst>:<kennung>` und werden nur als ganze Zeichenkette verglichen; die Kennung eines Dienstes kann `:` und `!` enthalten (Matrix-Raum-IDs). Das Kanalmuster ist deshalb je Dienst zu prüfen (`isChatChannel`); ein künftiges `ChatProvider`-Interface könnte `channelPattern` mitbringen.
- Der Fortschritt der Abfrage (Telegram `offset`, Matrix `next_batch`), die erste Synchronisation ohne Verlauf, Backoff und das Überspringen unbrauchbarer Ereignisse (MAX_ATTEMPTS und SKIP_AFTER_MS) sind in beiden Plugins gleich und könnten als kleiner Helfer ins SDK.
- Einladungen und Verschlüsselung sind Sache des Betreibers; das Interface braucht dafür nichts. Für Dienste mit konfigurierbarem Host ist `permissions.network` statisch; Plugins wie `scm-gitea` lassen es leer und nehmen den Host der Konfiguration als Freigabe.

## Folgen

Beides sind optionale Erweiterungen, bestehende Plugins bleiben gültig. Die Änderung an `index.ts` braucht eine Freigabe des Betreibers (harte Regel).

## Ergänzung nach dem zweiten Plugin (chat-slack, Baustein C)

- `listReplies` kann bei Slack den echten Verlauf lesen (`conversations.replies`); bei Telegram nur, was das Polling gesehen hat. Das SDK sollte `listReplies` als optional und „best effort“ beschreiben.
- Die Bestätigung gehört dem Plugin: Slack bestätigt erst nach erfolgreicher Verarbeitung durch den Server (kein Ack ⇒ Wiederzustellung), Telegram über den Offset. `onMessage`-Handler müssen deshalb bei Fehlern **werfen** und bei Erfolg normal zurückkehren; das sollte im SDK-Vertrag stehen.
- Slash-Befehle sind eine dritte Eingabeart ohne Nachricht (`ref`). Das Plugin legt einen Anker an; das SDK braucht dafür nichts, aber `ChatInbound.ref` sollte ausdrücklich „Nachricht, an die Antworten gehen“ heißen.
- Die Ereignis-Kennung kann aus Kanal und Nachricht abgeleitet werden (`msg:<kanal>:<ts>`), damit zwei Ereignisarten derselben Nachricht (`message`, `app_mention`) für die Deduplizierung des Servers eins sind.
- Slack-Text ist kodiert (`<@U…>`, `<url|text>`, `&lt;`); die Entschärfung liegt im Plugin (`decodeText`), der Server behandelt den Text weiter als Fremdtext.
