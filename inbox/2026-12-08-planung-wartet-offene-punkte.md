# Planung wartet auf Abhängigkeiten: offene Punkte

Zur Änderung an Entscheidung 0005, Punkt 7, und 0020 (Nachtrag). Nichts davon blockiert die Umsetzung.

1. **Ersetzter Plan bleibt stehen.** Bei `replan` bleibt der alte Plan unverändert in der Datenbank (nicht auf „abgelehnt“ gesetzt, kein Löschen). War er schon freigegeben (`approved` oder `queued`), zählt er für `retry` weiter als „freigegebener Plan“ (`hasApprovedPlan`). Scheitert die neue Planung (`step-failed`) und wird die Aufgabe danach wiederholt, ginge sie mit dem alten Plan nach `queued`. Die Frage ist, ob ein ersetzter Plan auf `rejected` gesetzt werden soll (z. B. `approval = { by: "system", decision: "rejected", comment: "veraltet" }`). Das ändert, was `WorkerService` als Plan für den Build wählt (zuletzt freigegebener, sonst jüngster). Bisher nicht gemacht.
2. **Bezeichnung der Spalte.** Das Board nennt die Spalte `planning` weiter „Wird geplant“ (`status.ts`; ein bestehender Test hängt daran), nicht „Planung“. Die Karte zeigt „Wartet auf: …“ wie in den anderen Spalten. Soll die Spalte umbenannt werden?
3. **Aufgaben mit früherem Bau-Lauf.** `checkStalePlan` ersetzt den Plan auch dann nicht, wenn es schon einen Build-Lauf gab (z. B. `queued` nach roter CI oder nach `retry`), weil sonst der Pull Request verwaist. Das ist strenger als „nicht ab `running`“; bitte bestätigen.
