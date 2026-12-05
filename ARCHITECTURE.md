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
  factory-plugin.json   Manifest (Typ PluginManifest)
  src/index.ts          export default PluginFactory<…>
  test/
```

Beispiel `factory-plugin.json`:

```json
{
  "name": "@factory/plugin-scm-github",
  "version": "0.1.0",
  "extensionPoint": "scm",
  "displayName": "GitHub",
  "permissions": { "network": ["api.github.com", "github.com"], "secrets": ["GITHUB_TOKEN"] },
  "configSchema": { "type": "object", "properties": { "defaultBase": { "type": "string", "default": "main" } } }
}
```

## packages/core

- **Plugin-Host** (`PluginHost`): sucht in `plugins/*` nach `factory-plugin.json`, prüft das Manifest mit zod (unbekannte Felder werden abgelehnt) und `configSchema` mit ajv. Die Konfiguration wird vor dem Laden des Codes geprüft; Defaults aus dem Schema werden eingesetzt. Einstieg: `exports["."]`/`main` aus `package.json`, sonst `dist/index.js`, sonst `src/index.ts`. Fehlerhafte Plugins landen in `failures`, die übrigen werden trotzdem geladen.
- **Rechte:** `ctx.secrets(name)` gibt nur Namen aus `permissions.secrets` an die Secret-Quelle weiter; alles andere wirft `PermissionDeniedError` (der Wert wird nie geloggt). `network`, `spawn` und `filesystem` stehen über `permissionsOf(name)` als Listen bereit; Sandbox und Worker setzen sie durch (`isHostAllowed`, `isSpawnAllowed`).
- **Event-Bus** (`TypedEventBus`): synchron, typisiert über `FactoryEvent`, `on`/`once`/`onAny` mit Abbestell-Funktion. Ein werfender Abonnent hält die anderen nicht auf; danach wirft `emit` den Fehler, außer es ist `onError` gesetzt.
- **Workflow-Engine:** reine Funktion `next(task, event, automation) → TaskStatus`, verbotene Übergänge werfen `InvalidTransitionError`.

| Zustand | Ereignis | Ziel |
| --- | --- | --- |
| `new` | `triage` | `triage` |
| `triage` | `triaged` / `need-info` | `planning` / `waiting-for-info` |
| `waiting-for-info` | `info-received` | `planning` |
| `planning` | `plan-ready` | `awaiting-approval` (Autopilot: `queued`) |
| `awaiting-approval` | `plan-approved` / `plan-rejected` | `queued` / `rejected` |
| `rejected` | `replan` | `planning` |
| `queued` | `run-started` | `running` |
| `running` | `run-succeeded` / `run-failed` | `in-review` / `failed` |
| `in-review` | `merged` | `done` |

`done` und `failed` sind Endzustände. Offene Punkte dazu stehen in `inbox/`.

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
