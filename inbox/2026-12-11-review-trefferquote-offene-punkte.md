# Trefferquote der Reviews: offene Punkte

Baustein: server, web – Messung `review-missed` (Entscheidung 0033/0036).

1. **Fix-Ticket erkennen:** Das SDK hat kein Feld „Ticket verweist auf PR“. Erkannt wird nur über einen ausdrücklichen Verweis im Ticket (`#<nr>` oder PR-URL `<repo>/pull/<nr>`, keine Textähnlichkeit, wie freigegeben) und die Annahme „Fix-Ticket“ = Label `bug`/`fix` oder Titel beginnt mit fix/bugfix/hotfix (`FIX_LABELS`, `FIX_TITLE_PATTERN` in `review-stats.ts`). `#<nr>` kann auch ein Issue gleicher Nummer meinen; Fehltreffer und Verpasstes sind möglich. Bitte prüfen, ob die Muster zu den Projekten passen.
2. **„Übernommen“ bei `advise`:** Der Server sieht nicht, ob ein Hinweis umgesetzt wurde. `hint` zählt als „nicht übernommen“; die Anzeige nennt das eine Näherung. Eine Auswertung über später gepushte Commits mit Änderung der Datei des Befunds wurde nicht umgesetzt.
3. **Rote CI:** Gezählt wird nur, wenn die Fremd-/Wackler-Erkennung den Fehler nicht abfängt und kein CI-Neustart aussteht; ein erster roter Lauf, der zunächst neu gestartet wird, zählt erst, wenn er danach wieder rot ist (im Zweifel nicht zählen).
4. **Export/Import:** `review-stats.json` wird nicht exportiert; nach einem Import beginnen die Kennzahlen bei null.
5. **Ausgang bei `review.changes = auto`:** Der Ausgang wird beim Review aus `classifyFindings` abgeleitet; verbrauchte Runden (Wechsel von Nachbesserung zu Neuplanung) sind nicht berücksichtigt.
