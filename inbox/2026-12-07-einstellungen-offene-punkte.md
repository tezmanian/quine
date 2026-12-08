# Einstellungen (Entscheidung 0019, Baustein B): offene Punkte

Stand: 2026-12-07. Die Frage zur Quelle „Datei“ (`worker-plugins.json`) ist mit der Freigabe beantwortet (der Worker bildet den wirksamen Wert und meldet ihn). Übrig (Punkt zu `snapshot.intervalMs` ist mit Baustein C erledigt):

1. **Mehrere Worker.** *Erledigt, siehe `2026-12-08-worker-anzeige.md`: Die UI zeigt alle Worker einzeln.* (Frühere Frage:) Der Server hält je Worker die letzte Meldung (zufällige `workerId` je Prozess). Die UI zeigt die jüngste Meldung. Laufen Worker mit unterschiedlicher Umgebung, sieht man nur einen davon. Soll die UI alle Worker einzeln zeigen?
2. **Mehr als 8 gleichzeitige Jobs per Umgebung.** Die UI erlaubt 1 bis 8; `QUINE_WORKER_CONCURRENCY` darf höher sein (der Worker legt dann entsprechend viele Plätze an). Ein UI-Wert gilt aber nie über 8 hinaus. Gewollt?
3. **Ein Zeitlimit über der Plugin-Obergrenze** wird nur gewarnt, nicht abgelehnt: Die Obergrenze kennt nur der Worker, der Server kann sie nicht prüfen. Die Warnung erscheint erst, wenn sich ein Worker gemeldet hat.
4. **Zeitlimit unter einer Minute in Tests:** Der Server verlangt mindestens 1 Minute; die Tests des Workers ersetzen deshalb die Antwort von `POST /worker/settings`.
5. **Kein Admin-Schutz.** Wie bisher gilt nur UI-Token bzw. Passwort (Entscheidung 0017 ist nicht umgesetzt).
