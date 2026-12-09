# Status-Label-Abgleich: offene Fragen

- **Von Hand wieder geöffnete, erledigte Aufgaben:** `listIssues` liefert nur offene Issues. Ist eine `done`/`cancelled`-Aufgabe von Hand wieder geöffnet worden, setzt der Abgleich `setStatus` neu und das GitHub-Plugin schließt das Issue wieder. Gewollt, oder soll der Abgleich solche Aufgaben auslassen?
- **Format `quine:<status>`:** Der Abgleich setzt das Label-Format des GitHub-Plugins voraus (wie schon die Entscheidungs-Labels im Server). Ein Tracker mit anderem Format bekäme in jeder Runde ein `setStatus`. Soll das SDK dafür ein Merkmal bekommen (z. B. `TrackerProvider.statusLabel(status)`)? SDK bleibt unverändert, daher nur Vorschlag.
- **Mehrlast:** Der volle Abgleich fragt alle 30 Minuten ohne `since` ab (GitHub: 100 Issues je Seite) und führt für jedes offene Issue `accept`/Entscheidungsprüfung aus. Bei sehr vielen offenen Issues könnte das Rate-Limit knapp werden; ggf. Takt konfigurierbar machen.
