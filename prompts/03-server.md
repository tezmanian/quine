Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/server` an (Node 22+, Hono oder Fastify, WebSocket).

- Startet den Plugin-Host aus `packages/core` und das Storage-Plugin; einziger Schreiber der Datenbank.
- REST: Projekte anlegen/lesen, Aufgaben anlegen (Chat), Pläne lesen, Plan freigeben/ablehnen, Läufe lesen, Plugin-Konfiguration lesen/setzen.
- Worker-API (Token-geschützt): `POST /worker/claim` gibt den nächsten Job, `POST /worker/runs/:id/events` nimmt `AgentEvent`s an, `POST /worker/jobs/:id/complete|fail`.
- WebSocket `/events` sendet alle `FactoryEvent`s an die UI.
- Scheduler: respektiert `maxParallelRuns` je Projekt, Priorität, `dependsOn`; bei `usage.limitHit` wird der Lauf `limit-paused` und mit `runAfter = resetsAt` neu eingereiht.

Tests: API-Tests für alle Endpunkte, Scheduler-Tests für Parallelität, Abhängigkeiten und Limit-Pause.
