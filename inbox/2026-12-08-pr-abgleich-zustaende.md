# PR-Abgleich: weitere Zustände?

Der Abgleich fragt jetzt `planning`, `awaiting-approval`, `approved`, `queued`, `running`, `in-review` ab.

1. `approved` stand nicht ausdrücklich in der Aufgabe; ich habe es ergänzt (gleiche Lücke in der Stufe „Vorschlag“). Bitte bestätigen.
2. `failed`, `rejected`, `waiting-for-info` werden nicht abgefragt (selten ein offener PR). Auch dort aufnehmen? Dann bräuchte der Workflow `merged`/`pr-closed` für diese Zustände.
3. Rest-Rennen: Wird der Merge erkannt, *während* `openFor` beim Hoster läuft (nach dem Lesen des Aufgabenstatus), kann noch ein neuer PR entstehen, bevor die Transaktion 409 meldet. Das Fenster ist klein; eine Sperre bräuchte eine Prüfung im Hoster-Aufruf.
