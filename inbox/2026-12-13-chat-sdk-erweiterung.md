# Vorschlag: Gesprächs-Erweiterung und Löschen von Identitäten im Plugin-SDK

Stand: 2026-12-13. Betrifft `packages/plugin-sdk/src/index.ts`, das nicht geändert wurde. Bezug: Entscheidung 0042 (Aufgaben aus dem Chat), Baustein A.

## Stand

- `apps/server/src/chat-extensions.ts` definiert die Gesprächs-Erweiterung (`service`, `capabilities`, `reply`, `listReplies`, `onMessage`) und den Type-Guard `chatExtensions(provider)` außerhalb des SDK (Muster `trackerExtensions`). `plugins/chat-telegram` setzt sie um. Wie in der Entscheidung vorgesehen, kommt der Vorschlag für die Aufnahme ins SDK nach dem zweiten Chat-Plugin; diese Notiz hält die Punkte fest, die sich schon jetzt zeigen.
- `TriggerSource.start(onTrigger)` kennt nur `projectId`, Titel und Text. Ein Chat-Plugin kennt keine Projekte und darf nichts auslösen, bevor der Server Konto, Kanal und Rechte geprüft hat; deshalb nutzt der Server `onMessage` und ruft `onTrigger` nie auf.
- `Repo<T>` (`StorageProvider.auth.identities`) hat kein `delete`. Gelöste Chat-Konten bekommen deshalb einen Grabstein im `subject` (`~unbound:<id>`; `chat-accounts.ts`).

## Vorschlag

1. Optional in `Notifier`/`TriggerSource` oder als eigenes Interface `ChatProvider` die Methoden aus `chat-extensions.ts` aufnehmen (`service: string`, `capabilities()`, `reply(threadRef, text, { buttons })`, `listReplies(threadRef, since)`, `onMessage(handler | undefined)`), mit den Typen `ChatCapabilities`, `ChatMessage`, `ChatInbound`.
2. `Repo<T>` um `delete?(id: Id): Promise<void>` erweitern (oder `AuthStore.identities` um `delete`), damit gelöste Bindungen wirklich verschwinden; danach entfällt der Grabstein.

## Folgen

Beides sind optionale Erweiterungen, bestehende Plugins bleiben gültig. Die Änderung an `index.ts` braucht eine Freigabe des Betreibers (harte Regel).
