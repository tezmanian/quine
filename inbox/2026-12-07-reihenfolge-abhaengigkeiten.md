# Reihenfolge und Abhängigkeiten aus dem Ticket: offene Punkte

Stand: 2026-12-07 (Entscheidung 0020). Die Fragen aus der Planung sind vom Betreiber beantwortet; hier steht, was bleibt.

## Beantwortet

- Blocker aus anderen Quellen gibt es nicht.
- Eine `done`-Aufgabe als Blocker gilt als erfüllt; `cancelled` und `failed` blockieren weiter, Warte-Kommentar und Karte nennen den Zustand.
- Last: höchstens 50 `listBlockers`-Aufrufe je Projekt und Durchlauf, am längsten nicht Abgeglichenes zuerst; die Grenze wird einmal gemeldet.

## Offen

1. **Kein Nachweis gegen die echte GitHub-API.** Die Tests nutzen nur msw. Antwortform, Rechte und Verfügbarkeit der Dependencies-API (z. B. GitHub Enterprise) sind nicht gegen GitHub geprüft.
2. **Zustand nur in `intake.json`.** Geht die Datei verloren, gelten Einträge aus dem Ticket als „von Hand“ und werden nicht mehr entfernt, wenn der Blocker im Ticket verschwindet. Externe Blocker fehlen bis zum ersten Abgleich; bis dahin baut der Scheduler nicht (fail closed).
3. **Abbruch bei Kreis.** Bei einem Kreis gilt die Aufgabe als nicht abgeglichen. War sie noch nie abgeglichen, baut sie erst, wenn der Kreis im Ticket behoben ist. Ist das gewollt, oder soll sie mit den übrigen Blockern bauen dürfen?
4. **Neue Abhängigkeit zwischen `queued` und `running`.** Ein Abgleich kann einer Aufgabe, die gerade startet, noch eine Abhängigkeit geben; der Scheduler prüft `dependsOn` bei jeder Vergabe, ein bereits gestarteter Lauf wird aber nicht angehalten.
