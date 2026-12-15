# Vorschlag: Ticket ausdrücklich schließen (`TrackerProvider.closeIssue`)

Anlass: Prüfaufgaben ohne Änderung (`outcome: "check"`) enden in `done` ohne PR; das Ticket wird heute nur über die Statusabgleichung (`setStatus(id, "done")`) geschlossen.

Problem: Ob ein Tracker bei `setStatus("done")` wirklich schließt, ist Sache des Plugins und für Quine nicht abfragbar. Der Kommentar am Ticket kann daher „Das Ticket bleibt offen“ nur bei fehlendem Tracker oder fehlender Methode sagen. Außerdem fehlt ein Grund (`completed` statt `not_planned`).

Vorschlag für `packages/plugin-sdk/src/index.ts` (nicht umgesetzt, das SDK ist gesperrt):

```ts
export interface TrackerProvider {
  /** Optional: Ticket mit Grund schließen; fehlt die Methode, bleibt es offen und der Kommentar sagt das. */
  closeIssue?(externalId: string, reason: "completed" | "not_planned"): Promise<void>;
}
```

Danach: `CheckOutcomeReports` ruft `closeIssue(…, "completed")`, wenn vorhanden (sonst wie bisher `setStatus` über die Statusabgleichung), und der Kommentar kann sicher sagen, ob das Ticket geschlossen wurde. Außerdem ließe sich `outcome` in `Plan` aufnehmen, damit der Nebenspeicher `plan-outcomes.json` entfällt.
