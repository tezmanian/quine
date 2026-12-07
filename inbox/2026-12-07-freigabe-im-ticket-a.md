# Freigabe im Ticket, Teil A: offene Punkte

Stand: 2026-12-07.

1. **Markierung beim PR-Link.** `tracker.link()` hat keinen Kommentartext; die Markierung `art=pr` kommt wie entschieden in Teil B aus dem GitHub-Plugin. Bis dahin erkennt Quine seinen PR-Link-Kommentar nicht an einer Markierung.
2. **Bestehende Einträge in `intake.json`.** Schon gemeldete Schlüssel (`approval:<task>:<plan>`) bleiben gültig: Für Pläne, die schon den alten Kommentar „Freigabe nötig“ bekommen haben, wird der Plan-Kommentar nicht nachgeholt.
3. **Weitere Markdown-Injektionen** im Plan (Bilder, Links mit Tracking) bleiben unbehandelt; entschärft werden nur `@` und HTML-Kommentare.
