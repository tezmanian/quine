# Entscheidung 0025: Neustart abgebrochener und fehlgeschlagener Aufgaben, auch per Label

Stand: 2026-12-08 · freigegeben durch den Betreiber. Anlass: #82 wurde abgebrochen (PR ohne Merge geschlossen) und ließ sich danach nicht mehr starten; es brauchte ein neues Ticket (#107). Ändert Entscheidung 0001 (Tabelle der Zustandsübergänge) an einer Stelle.

## 1. `cancelled` ist kein Endzustand mehr

- Neuer Übergang **`cancelled` → `planning` über das vorhandene Ereignis `retry`**. Aus `cancelled` geht es immer über einen **neuen Plan**: Wer abgebrochen hat, wollte den alten Stand nicht; ein freigegebener Plan von damals wird nicht wieder benutzt.
- `failed` bleibt wie bisher (`retry` → `queued` mit freigegebenem Plan, sonst `planning`).
- `done` bleibt Endzustand.
- **Keine SDK-Änderung:** `retry` gibt es in `WorkflowEvent` schon. Geändert werden die Tabelle in `packages/core/src/workflow.ts` (`TERMINAL_STATUSES` nur noch `done`) und deren Tests.
- Web-UI: Der Knopf „Erneut versuchen“ erscheint auch bei `cancelled` (Beschriftung dort „Wieder öffnen“), Rolle wie bisher (`retryTask`, member).
- Der alte, geschlossene PR bleibt zu. Der nächste Bau öffnet einen neuen PR; der Branch `quine/<Aufgabe>` muss dafür benutzbar sein (bestehender Branch vom alten PR: so behandeln wie beim Neustart nach `failed`; der Plan klärt das, Test dafür).

## 2. Label `quine:neustart`

- Gilt für Aufgaben aus dem Tracker im Status `failed` oder `cancelled`. Wirkung wie „Erneut versuchen“ in der Web-UI.
- **Wer:** dieselben Regeln wie bei der Freigabe per Label (Entscheidung 0018): `approvers` des Tracker-Plugins, ungültig = niemand, sonst Hinweis „darf nicht neu starten“ einmal im Ticket.
- **Wann zählt es:** nur ein Label-Ereignis **nach** dem letzten Statuswechsel der Aufgabe (Zeitpunkt aus dem Server, nicht aus dem Ticket). Ein Label, das schon vorher hing, zählt nicht.
- Danach entfernt Quine das Label (über `setStatus`, wie bei den Entscheidungs-Labels). In anderen Status wird das Label nur entfernt, ohne Wirkung.
- Ein Grund im Kommentar ist nicht nötig. Steht nach dem Ende ein Kommentar desselben Logins, hängt der Server ihn wie einen Änderungswunsch an den Text der Aufgabe (Abschnitt „Hinweis beim Neustart“), damit der neue Plan ihn kennt; entschärft, höchstens 20.000 Zeichen.
- Beim Wechsel nach `failed` oder `cancelled` schreibt Quine einmal ins Ticket, wie es weitergeht: „Neu starten mit dem Label `quine:neustart`“ (Markierung, einmal je Ende).

## Später

Neustart gezielt mit dem alten Plan aus `cancelled` (falls sich das als nötig erweist).
