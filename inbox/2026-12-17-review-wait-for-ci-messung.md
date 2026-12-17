# Messung zu `review.waitForCi`: Reviews vor dem CI-Ende und durch CI-Fix überholte Reviews

Die Aufgabe verlangt im PR-Text Zahlen: Wie viele Reviews der letzten Tage liefen vor dem CI-Ende, und wie viele davon wurden durch einen CI-Fix überholt? In der Sandbox liegen keine Produktivdaten, die Zahlen sind **nicht gemessen**.

## Messmethode (Betreiber)

- Review-Vergabe je Kopf: `review-agent.json` (`results[*].at`, `commit`).
- CI-Ende je Kopf: `ci.json`; es hält den Kopf und die Namen roter Läufe, aber kein Ende der CI, daher das Ende am SCM lesen (`completed_at` der Checks des Kopfes).
- „Vor dem CI-Ende“: Ergebnis-Zeit `at` des Reviews < Ende der CI des Kopfes.
- „Überholt“: Nach dem Review kam ein neuer Kopf per Reparaturlauf `fix.kind = ci` (`ci.json`, `handledCommits[...]` mit Zustand `repaired`).

## Vorschlag

Beim Start jedes Reviews den CI-Stand (`none`, `running`, `done`, rot/grün) in `review-stats.json` festhalten, damit beide Zahlen ohne SCM-Abfrage ablesbar sind. Das ist eine Änderung am Format von `review-stats.json` und nicht Teil dieses PR.
