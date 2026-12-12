# Plugins der Worker in der Plugin-Liste

**Kontext:** Die Plugin-Liste (`/plugins`) soll Server- und Worker-Plugins unterscheiden.

**Befund:** Der Server kennt die Plugins der Worker nicht. Heartbeat und Registrierung (`settings.ts`, `workerReports`) melden nur Kennungen wie `buildSha`, keine Plugin-Liste. `GET /api/plugins` zeigt deshalb ausschließlich Server-Plugins. Eine Spalte „Quelle“ (Server/Worker) wäre immer „Server“ und wurde daher nicht gebaut.

**Vorschlag:** Worker melden im Heartbeat `plugins: [{ name, version, extensionPoint, status }]`; der Server hält sie je Worker und liefert sie in `GET /api/plugins` mit `source: "worker"` und `workerId`. Dafür ist nur eine Server-/Worker-Protokollerweiterung nötig, nicht das Plugin-SDK (`packages/plugin-sdk/src/index.ts` bleibt unverändert).

**Frage:** Soll das Protokoll erweitert werden?
