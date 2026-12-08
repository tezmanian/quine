# Entscheidung 0005: Antworten auf die offenen Fragen aus Runde 3 (apps/server)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Diese Datei ist die Freigabe für die genannten Änderungen an `packages/plugin-sdk`.

1. **Plan vom Worker:** `result.plan` in `POST /worker/jobs/:id/complete` passt (Pflicht bei `plan`-Jobs). Build-Ergebnisse kommen in Runde 7 dazu (`result.pullRequest`), bis dahin `result.summary`.
2. **Job-Arten:** `plan` und `build` reichen für Phase 1. `analyze`, `check` und `review` kommen mit den passenden Workflow-Schritten.
3. **Triage:** Automatische Triage ist für Phase 1 richtig. Ein Triage-Agent kommt mit der Ticket-Annahme in Phase 2.
4. **Ablehnen:** Passt. Ablehnung führt direkt in die Neuplanung, der Kommentar geht an den Planer.
5. **Autopilot:** `approval.by = "autopilot"` passt.
6. **Scheduler auf Zug:** Passt. Priorität, Projekt-Limits und Abhängigkeiten entscheidet der Server beim `claim`; die Job-Tabelle bleibt einfach.
7. **Abhängigkeiten:** Planen darf schon vorher laufen. Nur `build` wartet, bis alle Abhängigkeiten `done` sind. *(Geändert durch den Nachtrag zu Entscheidung 0020 vom 2026-12-08: Standardmäßig wartet jetzt auch `plan`; das alte Verhalten gilt nur mit `deps.planEarly = on` je Projekt.)* Ist eine Abhängigkeit `cancelled` oder `failed`, bleibt die Aufgabe stehen und die API zeigt sie als blockiert (`blockedBy` mit IDs und Status); abgebrochen wird sie nicht automatisch.
8. **Limit-Pause:** Passt so, inklusive 409 für den alten Job und `QUINE_LIMIT_FALLBACK_MS`.
9. **Sperren nach Neustart:** Der Server soll für Korrektheit keinen Zustand im Arbeitsspeicher brauchen. SDK-Ergänzung: `jobs.get(id)`. Der Server liest Token, Versuche und Lauf aus dem Job (der Lauf steht im `payload`); der Zwischenspeicher darf bleiben, ist aber nur noch Beschleunigung. `runId` im Body von `complete`/`fail` entfällt.
10. **Herzschlag:** SDK-Ergänzung: `jobs.extend(id, lockToken, lockMs)`. Jedes `POST /worker/runs/:id/events` verlängert die Sperre des zugehörigen Jobs; dazu `POST /worker/jobs/:id/heartbeat` für lange stille Phasen. `QUINE_LOCK_MS` sinkt auf 5 Minuten.
11. **UI-API ohne Anmeldung:** Für Phase 1 akzeptiert, solange der Server nur auf `127.0.0.1` lauscht. Wird `QUINE_HOST` auf etwas anderes gesetzt, startet der Server nur mit gesetztem `QUINE_UI_TOKEN` (einfacher Bearer-Token für `/api` und `/events`). Eine richtige Anmeldung ist eine eigene Entscheidung.
12. **Plugin-Konfiguration:** Neustart erforderlich und `managed_by_server` für den Datenbankpfad: passt.
13. **Fehlerereignis:** SDK-Ergänzung: `FactoryEvent` `{ type: "server.error"; message; source?; at }`. Keine Stacktraces und keine Secrets im Ereignis.

**Hinweis `dist/` vor Quelle:** Bleibt vorerst. Tests in der CI laufen ohne Build, dort gibt es kein Problem. Lokal nach `pnpm -r build` gilt: vor `pnpm test` erneut bauen oder `dist/` löschen. Wird in Runde 9 (Build vor Tests) gelöst.

**Abhängigkeiten:** `hono`, `@hono/node-server`, `ws`, `@types/ws`, `zod` sind akzeptiert. Der eigene `.env`-Parser ist in Ordnung.
