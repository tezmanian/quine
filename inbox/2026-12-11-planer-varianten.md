# Mehrere Planer als Varianten (Entscheidung 0036, Baustein C): Annahmen

Umgesetzt nach dem freigegebenen Plan. Folgendes war offen und wurde angenommen; bitte vor dem Merge bestätigen.

1. **Nacheinander.** Planer-Läufe und Variantenbewertungen laufen nacheinander, je Aufgabe einer zur Zeit (der Scheduler vergibt je Aufgabe nur einen Lauf, wie bei den Prüfern). n Planer × m Prüfer ergeben n·m Prüfläufe; Kosten und Dauer steigen entsprechend. Parallel wäre ein eigener Baustein am Scheduler (`worker.concurrency`).
2. **Keine Überarbeitung bei Varianten.** Bei mehreren Varianten gibt es keine Überarbeitungsrunden (`planning.maxRounds` gilt nicht); die Variante mit den besten Bewertungen geht zur Freigabe, ihre Befunde stehen im Kommentar.
3. **Rangfolge.** Erst Varianten, die alle Prüfer bestehen (`passed`), dann höherer Durchschnitt der Punkte (fehlende Bewertung = 0), dann die Reihenfolge der Planer.
4. **Ohne Prüfer** (`planning.critics` = 0) geht Variante 1 (der erste Planer, der einen Plan lieferte) zur Freigabe; die übrigen sind unbewertete Varianten.
5. **Rückfragen.** Fragt ein Planer zurück, werden die bereits geschriebenen Varianten der Runde verworfen; nach der Antwort planen alle Planer neu und bekommen die Klärungshistorie. Es zählt die Frage des ersten fragenden Planers.
6. **Ablage.** Die Varianten stehen nur in `plan-variants.json` (Sammelphase) und `plan-review.json` (Bewertung, Rang, Planinhalt); beide sind nicht im Export. Das SDK (`packages/plugin-sdk/src/index.ts`) bleibt unverändert. Nach einem Import fehlen Varianten; eine Aufgabe in `planning` plant neu.
7. **Planer-Fehlschlag.** Ein endgültig gescheiterter Planer-Lauf zählt als fehlende Variante; erst wenn keine Variante bleibt, gilt der Planungsfehler wie bisher (`step-failed`).
8. **Freigabe einer anderen Variante** nur über Web-UI/API (`POST /api/plans/:id/approve` mit `variantId`), nicht per Ticket-Kommentar oder Label; dort gilt die Freigabe der besten Variante. Die automatische Freigabe gilt nur für die beste Variante.
9. **Wartegrund.** Die Anzeige „Planer 2 von 3 plant“ / „Varianten werden bewertet“ kommt aus `plan-variants.json` bzw. `plan-review.json`.
