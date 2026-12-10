# Offene Fragen: Planung mit Prüfern (0029 C)

Stand 2026-12-10. Umgesetzt mit den Vorgaben des Betreibers bei der Freigabe („im Zweifel Mensch“); die Annahmen stehen in `SPEC.md`, Abschnitt „Planung mit Prüfern“.

1. **Plan mit leerer Dateiliste:** `alwaysHuman` ist nicht prüfbar. Umgesetzt: nie automatisch freigeben, Grund im Plan („keine Dateien“). Bitte bestätigen.
2. **Autopilot mit Prüfern und `autoApprove.autopilot` aus:** Umgesetzt: `awaiting-approval` wie bei „Halbautomatisch“ (der Autopilot springt mit Prüfern nie direkt nach `queued`). Tracker-Aufgaben im Autopilot folgen `semiAuto` (bestehende Ausnahme).
3. **Gescheiterter oder ungültiger Prüfer-Lauf:** zählt als nicht bestanden (Hinweis in der Bewertung), löst allein keine Überarbeitung aus; ist die Runde vollständig, geht die Aufgabe nach `awaiting-approval`. Die übrigen Prüfer der Runde laufen weiter (Information für den Menschen). Offen: Soll ein gescheiterter Prüfer sofort alle weiteren Prüfer der Runde sparen?
4. **Mehr Prüfer-Dateien als `critics`:** Es zählen die ersten `critics` Dateien nach Name; die übrigen bleiben ungenutzt. Offen: Soll stattdessen ein Hinweis im Live-Log erscheinen oder die Auswahl einstellbar sein (z. B. `planning.criticFiles`)?
5. **Export von `plan-review.json`:** bewusst **nicht** exportiert (anders als `review-agent.json`): Der Zustand gehört zu einem laufenden Ablauf, die Bewertungen sind nach einem Import nicht mit den Läufen verknüpft. Folge: Nach einem Import fehlen die Bewertungen auf der Plan-Karte. Offen: Export wie `review-agent.json` nachziehen?
6. **Rundenzählung:** `planning.maxRounds` zählt Überarbeitungen (0 = keine), Prüfrunden sind höchstens `maxRounds + 1`. Entspricht `critics × (maxRounds + 1)` aus 0029 C7.
7. **Überholte Pläne:** Ein überarbeiteter Plan ersetzt den vorigen; der alte wird von `system` mit „überarbeitet nach der Planprüfung“ abgelehnt (`approval.decision = "rejected"`), damit er nie freigegeben wird.
8. **Prüfer-Läufe nacheinander:** je Aufgabe ein Prüfer zur Zeit (einfachster sicherer Ablauf); parallele Prüfer wären eine spätere Optimierung.
