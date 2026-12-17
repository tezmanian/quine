# Startseite „Cockpit“

Die Startseite (`/`) ist das Cockpit (Vorbild: Dagu „Overview“), das Board liegt auf einer eigenen Seite (`/board`; alte Adressen wie `/?status=done` leiten dorthin weiter). Bereiche: **Braucht dich** (Freigaben, Rückfragen, Pull Requests zum Merge, aufgegebene Läufe), **Läuft** (Aufgabe, Stufe, Agent, Dauer), **Als Nächstes** (Warteschlange mit Grund) und **Zuletzt gemergt** (24 Stunden), dazu die Kennzahlen heute (gemergt, fehlgeschlagen, API-Preis) und die Auslastung der Worker. Filter nach Projekt über die Auswahl der Seitenleiste; es erscheinen nur Projekte mit Zugang (Entscheidung 0038), Systemaufgaben und archivierte Aufgaben fehlen.

- **Begriffe:** Freigabe = Aufgabe in `awaiting-approval`; Rückfrage = `waiting-for-info`; Pull Request zum Merge = `in-review` mit PR; aufgegebener Lauf = Aufgabe `failed` (startet nicht von selbst neu); gemergt = `done`, gezählt ab der letzten Änderung der Aufgabe.
- **Tagesgrenze:** „Heute“ beginnt um 00:00 in der Zeitzone des Servers (`TZ`, sonst Europe/Berlin); „Zuletzt gemergt“ sind die letzten 24 Stunden.
- **API-Preis heute:** Summe der heute gemeldeten Läufe zum API-Preis (Entscheidung 0035). Läufe ohne Preisangabe zählen nicht als 0; die Summe ist dann als unvollständig gekennzeichnet (`+`).
- Je Bereich höchstens 50 Einträge, der Rest wird als „+ N weitere“ angezeigt.
