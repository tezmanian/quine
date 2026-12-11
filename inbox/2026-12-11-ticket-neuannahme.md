# Neuannahme aus dem Ticket: offene Punkte

- **„Abgelehnt“:** Die Aufgabe sagt „abgebrochen oder abgelehnt“. Umgesetzt für `failed` und `cancelled`; `rejected` ist ein Zwischenzustand (Plan abgelehnt, Neuplanung folgt) und `done` startet bewusst nicht neu. Bitte bestätigen.
- **Zwei Wege:** Setzt jemand zugleich `quine:neustart` und das `intakeLabel` neu, kann die alte Aufgabe neu starten oder eine neue entstehen. `accept` läuft vor `restartByLabel`; hat `accept` eine neue Aufgabe angelegt, trifft `quine:neustart` die neue (nicht failed/cancelled → Label wird nur entfernt). Reicht das so?
- **Uhren:** Ende der Aufgabe = `task.updatedAt` (Serveruhr), Label-Ereignis = Uhr des Trackers; bei kleinen Abweichungen kann ein Label knapp danach verworfen werden (wie bei `quine:neustart`).
- **Merker im Speicher:** Nach einem Neustart des Servers fragt jede beendete Aufgabe einmal `listLabelEvents` ab, sobald das Issue nach dem Ende geändert wurde.
- **Web/Export:** Zwei Aufgaben mit gleicher Ticketnummer erscheinen in Listen doppelt (gewollt als Verlauf); in der UI nicht geprüft. Die Schlüssel `reintake:<id>` und `denied-intake:…:<at>` werden vom Export nicht mitgenommen.
