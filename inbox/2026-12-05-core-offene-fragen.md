# Runde 1 (packages/core): offene Fragen

Stand: 2026-12-05. Die Runde ist grün (`pnpm test`, `pnpm typecheck`). Wo die Vorgaben offen waren, habe ich die unten genannte Annahme umgesetzt; bitte bestätigen oder korrigieren.

## Workflow-Engine

1. **`suggest` vs. `semi-auto`:** SPEC.md unterscheidet nur Autopilot (überspringt `awaiting-approval`). Beide anderen Stufen verhalten sich in `next()` gleich. Gibt es einen Unterschied, der die Zustände betrifft (z. B. Freigabe auch nach dem Lauf vor dem PR)?
2. **`failed`:** Annahme: nur `running --run-failed--> failed`, danach Endzustand. Sollen auch Triage/Planung scheitern können? Gibt es einen Retry-Weg (`failed → queued`)?
3. **Limit-Pause:** `limit-paused` ist ein Status des *Laufs* (`Run`), nicht der Aufgabe. Annahme: Die Aufgabe bleibt währenddessen `running`; kein eigenes Ereignis. Soll die Aufgabe stattdessen zurück nach `queued`?
4. **`rejected`:** Annahme: Zwischenzustand. `awaiting-approval --plan-rejected--> rejected --replan--> planning`. Soll man eine Aufgabe auch endgültig ablehnen/abbrechen können (z. B. `cancelled`)? Dafür fehlt ein `TaskStatus`.
5. **Review-Schleife:** Kein Weg von `in-review` zurück (z. B. „Änderungen angefordert“ → `queued`/`planning`). Gewünscht?
6. **Ereignisnamen:** `WorkflowEvent` ist im Kern definiert, nicht im SDK (`triage`, `triaged`, `need-info`, `info-received`, `plan-ready`, `plan-approved`, `plan-rejected`, `replan`, `run-started`, `run-succeeded`, `run-failed`, `merged`). Passt das, oder soll es ins SDK?

## Plugin-Host

7. **Verweigerte Secrets:** `ctx.secrets()` wirft `PermissionDeniedError` (statt `undefined`), damit Fehlkonfiguration sofort auffällt; es wird eine Warnung ohne Wert geloggt. Freigegebene, aber nicht gesetzte Secrets liefern `undefined`. Einverstanden?
8. **Secret-Quelle:** Standard ist „keine Secrets“. `envSecretSource(process.env)` muss der Server bewusst übergeben. Woher sollen Secrets im Betrieb kommen (Umgebung, Datei, Datenbank)?
9. **Strenge Manifeste:** Unbekannte Felder in `factory-plugin.json` (auch in `permissions`) werden abgelehnt, damit Tippfehler bei Rechten auffallen. Oder lieber tolerant?
10. **Netzwerk-Wildcards:** `isHostAllowed` versteht zusätzlich `*.domain` (nur Subdomains). Gewünscht oder nur exakte Hosts?
11. **Plugins ohne `configSchema`:** Die Konfiguration wird dann ungeprüft durchgereicht. OK?

## Event-Bus

12. **Fehler in Abonnenten:** Alle Abonnenten laufen; danach wirft `emit` den Fehler (mehrere als `AggregateError`), außer der Server setzt `onError`. Damit kann ein fehlerhafter Abonnent bis zum Plugin durchschlagen, das `emit` aufruft. Soll der Server standardmäßig nur loggen?

## Vorschläge zum SDK (nicht umgesetzt, `packages/plugin-sdk` unverändert)

13. **Typen ohne Build:** `@factory/plugin-sdk` zeigt mit `exports`/`types` nur auf `dist/`. Damit `pnpm typecheck` ohne vorherigen Build läuft, nutzt `packages/core/tsconfig.json` ein `paths`-Mapping auf `../plugin-sdk/src/index.ts`. Vorschlag: im SDK-`package.json` eine Bedingung `"development"`/`"source"` auf `src/index.ts` ergänzen oder `pnpm build` vor `typecheck` laufen lassen. `pnpm --filter @factory/core build` braucht derzeit ein gebautes SDK.
14. **Rechte im Kontext:** `PluginContext` enthält die Rechte nicht. Plugins wie `sandbox-docker` brauchen die Netz-Allowlist anderer Plugins; heute liefert sie `PluginHost.permissionsOf(name)`. Reicht das, oder soll `PluginContext` ein Feld `permissions` bekommen?

## Neue Abhängigkeiten (Begründung für den PR-Text)

- `zod`: Manifest-Prüfung, so in `prompts/01-core.md` verlangt.
- `ajv`: JSON-Schema-Prüfung von `configSchema`, so in `prompts/01-core.md` verlangt.
- `vitest`: Testwerkzeug laut AGENTS.md/ARCHITECTURE.md.
- `@types/node`: Typen für `fs`, `path`, `url` im Plugin-Host.
