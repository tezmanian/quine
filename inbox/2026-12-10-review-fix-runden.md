# Review-Agent `fix`: offene Punkte (Entscheidung 0027 C)

1. **Rundenzähler zurücksetzen:** Umgesetzt wie bei `gate`: Nur ein Mensch (Änderungswunsch in der Web-UI, „Changes requested“ im PR-Review, `/quine`-Auftrag) setzt `fixRounds` zurück, der Review-Agent nie. Die Entscheidung nennt es nicht ausdrücklich. Bitte bestätigen.
2. **`review.fixRounds = 0`:** Umgesetzt als „nie nachbessern“; bei wichtigen Befunden gibt es einmal je Commit den Kommentar „bitte ansehen“ (zusätzlich zum Review-Kommentar). Alternative: ganz still wie `advise`.
3. **Reihenfolge der Zählung:** Die Nachbesserung erhöht `fixRuns` (`fix.maxRuns`) und prüft die Grenze; ein `/quine`-Auftrag setzt `fixRuns` weiter zurück.
4. **Rückfall:** Verlangt ein Befund mehr als der Plan (`.quine/needs-plan.md`), läuft wie bei `/quine` der Weg über `changes-requested` mit neuem Plan (Quelle `fix`, setzt `fixRounds` nicht zurück).
