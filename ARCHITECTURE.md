# ARCHITECTURE

## Überblick

```
apps/web (Next.js) ──REST/WS──► apps/server ──Jobs/Ereignisse über API──► apps/worker
                                   │                                         │
                                   ├─ packages/core (Plugin-Host, Workflows) ├─ Sandbox je Lauf (Docker, Git-Worktree)
                                   └─ Storage-Plugin (SQLite)                └─ Agent-CLI mit Abo + MCP-Werkzeuge
```

- **Server** ist der einzige Schreiber der Datenbank und der einzige, der Jobs aus der Job-Tabelle zuteilt.
- **Worker** läuft dort, wo die Agent-CLIs angemeldet sind (Rechner oder eigener Server). Er braucht keinen Datenbankzugang.
- **Plugins** werden vom Plugin-Host im Server geladen. Agent- und Sandbox-Plugins werden zusätzlich im Worker geladen.

## Monorepo

```
apps/
  web/        Next.js App Router, shadcn/ui
  server/     Node 22+, TypeScript, Fastify oder Hono, WebSocket
  worker/     Node 22+, TypeScript
packages/
  plugin-sdk/ Interfaces (Vertrag, nur mit Freigabe ändern)
  core/       Plugin-Host, Event-Bus, Workflow-Engine
plugins/
  agent-claude-code/
  sandbox-docker/
  scm-github/
  storage-sqlite/
```

Werkzeuge: pnpm-Workspaces, TypeScript strict, vitest, eslint, Playwright für die UI.

## Plugin-Pakete

Jedes Plugin hat:

```
plugins/<name>/
  quine-plugin.json   Manifest (Typ PluginManifest)
  src/index.ts          export default PluginFactory<…>
  test/
```

Beispiel `quine-plugin.json`:

```json
{
  "name": "@quine/plugin-scm-github",
  "version": "0.1.0",
  "extensionPoint": "scm",
  "displayName": "GitHub",
  "permissions": { "network": ["api.github.com", "github.com"], "secrets": ["GITHUB_TOKEN"] },
  "configSchema": { "type": "object", "properties": { "defaultBase": { "type": "string", "default": "main" } } }
}
```

## packages/core

- **Plugin-Host** (`PluginHost`): sucht in `plugins/*` nach `quine-plugin.json`, prüft das Manifest mit zod (unbekannte Felder werden abgelehnt) und `configSchema` mit ajv. Die Konfiguration wird vor dem Laden des Codes geprüft; Defaults aus dem Schema werden eingesetzt. Ohne `configSchema` ist nur eine leere Konfiguration erlaubt. Einstieg: `exports["."]`/`main` aus `package.json`, sonst `dist/index.js`, sonst `src/index.ts`. Fehlerhafte Plugins landen in `failures`, die übrigen werden trotzdem geladen.
- **Rechte:** `ctx.secrets(name)` gibt nur Namen aus `permissions.secrets` an die Secret-Quelle weiter; alles andere wirft `PermissionDeniedError` (der Wert wird nie geloggt). `network`, `spawn` und `filesystem` stehen über `permissionsOf(name)` als Listen bereit; Sandbox und Worker setzen sie durch (`isHostAllowed`, `isSpawnAllowed`). Netzwerk-Einträge sind exakte Hosts oder `*.domain.tld` (gilt für Subdomains, nie für die Domain selbst; kein `*` allein, kein `*.tld`); Wildcards werden beim Laden als Warnung geloggt.
- **Event-Bus** (`TypedEventBus`): synchron, typisiert über `FactoryEvent`, `on`/`once`/`onAny` mit Abbestell-Funktion. Ein werfender Abonnent hält die anderen nicht auf; danach wirft `emit` den Fehler, außer es ist `onError` gesetzt (der Server setzt es, siehe Entscheidung 0001).
- **Workflow-Engine:** reine Funktion `next(task, event, automation, { hasApprovedPlan }) → TaskStatus` mit `WorkflowEvent` aus dem SDK, exakt nach der Tabelle in [docs/decisions/0001-runde-1.md](docs/decisions/0001-runde-1.md#zustandsübergänge-verbindlich). Verbotene Übergänge werfen `InvalidTransitionError`; `retry` ohne `hasApprovedPlan` wirft `MissingWorkflowContextError`.
- **Typen ohne Build:** `@quine/plugin-sdk` wird über die Export-Bedingung `source` (`customConditions` in `tsconfig.base.json`) direkt aus `src/` aufgelöst. `tsconfig.build.json` von `packages/core` schaltet sie ab und baut gegen das gebaute SDK (`pnpm -r build`).

## plugins/storage-sqlite

- **Treiber:** Drizzle über `better-sqlite3` (synchron, nativ). WAL, `foreign_keys = ON`, `busy_timeout` 5 s, `synchronous = NORMAL`. Konfiguration `path` (Standard `data/quine.db`, relativ zum Arbeitsordner des Servers; fehlende Ordner werden angelegt). Rechte: nur `filesystem: "data-dir"`.
- **Schema:** `projects`, `tasks`, `plans`, `runs`, `evidence`, `jobs` (`src/schema.ts`). UUIDs als Text, Zeitstempel als ISO-Text (UTC, mit Millisekunden), Arrays/Objekte als JSON-Text, optionale Felder als NULL. Fremdschlüssel ohne Kaskade: `tasks → projects`, `plans/runs → tasks`, `evidence → projects`.
- **Migrationen:** `pnpm --filter @quine/plugin-storage-sqlite db:generate` (drizzle-kit) schreibt nach `plugins/storage-sqlite/drizzle/`; die Dateien werden eingecheckt. `migrate()` führt sie aus, mehrfaches Aufrufen ist harmlos. Die Fabrik öffnet nur die Datenbank, der Server ruft `migrate()` beim Start auf.
- **Jobs:** `claim(kinds, lockMs)` läuft in `BEGIN IMMEDIATE` (ein Schreiber zugleich, auch über Verbindungen und Prozesse) und vergibt den ältesten fälligen Job: `status = queued` oder `locked` mit abgelaufener Sperre, `runAfter` erreicht. `attempts` zählt jede Vergabe. Jede Vergabe erzeugt einen neuen zufälligen `lockToken` (Spalte `lock_token`), der im `Job` zurückkommt.
- **Sperr-Token:** `complete(id, lockToken)` und `fail(id, lockToken, error, retryAfter?)` ändern den Job nur, wenn `id`, `lock_token` und `status = 'locked'` zugleich passen (eine einzige UPDATE-Anweisung, danach werden die betroffenen Zeilen geprüft). Unbekannte ID: `NotFoundError`; sonst, z. B. weil die Sperre abgelaufen ist und ein anderer Worker den Job inzwischen hat: `LockLostError` (mit `jobId`), der Job bleibt unverändert beim neuen Inhaber. Nach Abschluss ist `lock_token` NULL. `fail` mit `retryAfter` stellt den Job wieder in die Warteschlange (`runAfter = retryAfter`), ohne `retryAfter` ist er endgültig `failed`; die Meldung bleibt als `lastError` am Job lesbar. Eine Obergrenze für `attempts` setzt der Scheduler im Server.
- **Transaktionen:** `transaction(fn)` hält pro Verbindung eine Transaktion; andere Aufrufe am selben Provider warten, bis sie endet. Innerhalb von `fn` nur den übergebenen Provider benutzen. Verschachtelte Aufrufe sind Savepoints.

## Agent-Anbindung

- Claude Code: `claude -p "<prompt>" --output-format stream-json` mit MCP-Konfiguration der Factory; Freigabe-Werkzeug als Berechtigungsabfrage. Genaue Flags vor der Umsetzung mit `claude --help` der installierten Version prüfen.
- Weitere Agents ab Phase 3 über ACP oder eigene Adapter. Ein Agent gilt erst als unterstützt, wenn ein echter Lauf dokumentiert ist.
- Abo-Limits: Adapter meldet `usage.limitHit`; Scheduler pausiert oder weicht aus.

## Datenhaltung

SQLite im WAL-Modus über Drizzle. Portables SQL: UUIDs als Text, Zeitstempel als ISO-Text, JSON nur zum Ablegen. Wechsel zu Postgres = neues Storage-Plugin mit eigenem Schema plus Datenexport.

## Sicherheit

- Container je Lauf, Netzwerk nur zu erlaubten Hosts (Anbieter-API, Repo-Hoster, Paket-Registries).
- CLI-Anmeldeordner nur lesend eingehängt.
- Tokens mit minimalen Rechten, als Secrets, nie in Logs.
- Aktionen außerhalb des Worktrees, Veröffentlichen und Systemänderungen fragen immer nach.
