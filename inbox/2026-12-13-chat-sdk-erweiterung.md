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

## Folgen

Beides sind optionale Erweiterungen, bestehende Plugins bleiben gültig. Die Änderung an `index.ts` braucht eine Freigabe des Betreibers (harte Regel).
