# e2e/settings-resave.spec.ts ist instabil (unabhängig vom Pausieren-Knopf)

Beobachtung: Der zweite Speichervorgang ohne Neuladen schlägt zeitweise fehl (global: `snapshot.retentionDays` bleibt „3“ statt „4“;
Projekt: Zeichenzähler bzw. Name bleibt beim alten Wert). In der CI traf es den globalen Test, lokal meist den Projekt-Test.
Reproduziert auch mit dem Stand von `main` (Build und Specs von main), also nicht durch den Pausieren-Knopf verursacht.
Ein Wiederholen von Eingabe und Speichern im Test (`toPass`) behebt es nicht; vermutlich ein echter Fehler im Zurücksetzen des
Formulars nach der Server-Aktion (`settings-form.tsx`, `key={settingsVersion(...)}`, #206). Bitte getrennt untersuchen.
