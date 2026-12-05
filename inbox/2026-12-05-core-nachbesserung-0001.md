# Nachbesserung Runde 1 nach Entscheidung 0001: Auslegungen

Stand: 2026-12-05. Die Fragen aus `2026-12-05-core-offene-fragen.md` sind durch `docs/decisions/0001-runde-1.md` beantwortet und umgesetzt. Drei Stellen habe ich ausgelegt; bitte bestätigen oder korrigieren.

1. **`plan-approved` in Autopilot:** Die Tabelle nennt nur `suggest` und `semi-auto`. Umgesetzt wie verlangt „exakt nach Tabelle“: in Autopilot ist `plan-approved` verboten (`InvalidTransitionError`).
2. **`retry` ohne Angabe:** `next()` hat einen optionalen vierten Parameter `{ hasApprovedPlan }`. Fehlt er bei `retry`, wirft `next()` `MissingWorkflowContextError`, statt still „kein Plan“ anzunehmen.
3. **Wildcards:** Außer `*` allein sind auch `*.tld` (z. B. `*.com`), `*` an anderer Stelle (`api.*.com`, `*github.com`) und Einträge mit Schema/Port (`https://…`) im Manifest verboten. Ist `*.com`-Verbot so gewollt?
4. **Bauen:** `pnpm --filter @factory/core build` schaltet die Bedingung `source` ab und braucht ein gebautes SDK (`pnpm -r build` baut in der richtigen Reihenfolge). `pnpm typecheck` und `pnpm test` brauchen keinen Build.
