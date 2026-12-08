# Board-Layout: offene Punkte

- **CI-Notiz („CI läuft/rot“):** Die API liefert den CI-Zustand des PR nicht in `GET /api/tasks`. Die Karte zeigt die Notiz deshalb nicht. Vorschlag: `TaskView.pullRequest.ci` (`running | failed | passed`) aus dem letzten Abgleich im Server ergänzen.
- **Laufzeit:** `TaskView.runningSince` (Start des laufenden Laufs) ist neu und kommt aus `Run.startedAt`. „seit 4 h“ bei wartender Freigabe nutzt `updatedAt` der Aufgabe, nicht den Zeitpunkt, an dem der Plan fertig wurde.
- **„Alle anzeigen“:** Das Archiv `/tasks?status=<status>` (#122) gibt es noch nicht (nur `/tasks/[id]`). Der Link fehlt bis dahin; `GET /api/tasks?archived=true` ist als Grundlage vorbereitet.
- **`board.maxCards` mit mehreren Projekten:** Das Limit gilt je Projekt innerhalb der Spalte (Wert des Projekts der Aufgabe); die Spalte kann also mehr Karten zeigen als ein einzelner Wert. Gilt nur für die Endzustände; aktive Spalten werden nie gekürzt.
