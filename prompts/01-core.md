Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `packages/core` an (TypeScript strict, vitest).

1. Plugin-Host
   - Findet Plugins in `plugins/*` über `factory-plugin.json`.
   - Validiert Manifeste gegen den Typ `PluginManifest` (zod) und die Konfiguration gegen `configSchema` (ajv).
   - Lädt den Default-Export (`PluginFactory`) und registriert ihn je `extensionPoint`.
   - Prüft Rechte: Ein Plugin bekommt im `PluginContext` nur die Secrets aus `permissions.secrets`. Netzwerk- und Spawn-Rechte werden als Liste bereitgestellt, damit Sandbox und Worker sie durchsetzen.
2. Event-Bus: typisiert über `FactoryEvent`, synchron, mit Abo-Funktion.
3. Workflow-Engine: reine Funktion `next(task, event, automation) → TaskStatus` nach dem Zustandsdiagramm in SPEC.md, inklusive `rejected → planning` und Autopilot.

Tests: Laden gültiger und ungültiger Manifeste, verweigerte Secrets, alle erlaubten und verbotenen Zustandsübergänge.
