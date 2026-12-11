# Klärung im Ticket, Baustein B (Modus auto): offene Punkte

Stand dieses PR: Modus `auto`, Rolle `answerer` über das Agentenmodell, Schwelle, Rückfall, Widerspruch, Export/Import, Web-Anzeige. Nicht oder nur vereinfacht umgesetzt:

## Mehrere Beantworter laufen nacheinander, nicht parallel
Die „Parallel-Vergabe mehrerer Agenten je Rolle“ (Folge-PR 1 aus `2026-12-11-agenten-a-offene-punkte.md`) gibt es noch nicht. Der Scheduler vergibt höchstens einen Lauf je Aufgabe gleichzeitig (`IN_PROGRESS`); darum erzeugt dieser PR je aktivem Answerer-Agenten einen Job, aber nacheinander. Die Auswertung (höchste Sicherheit je Frage, Widerspruch → Mensch) ist für beliebig viele Agenten fertig und getestet. Kommt die Parallel-Vergabe, genügt es, `IN_PROGRESS` für Jobs der Art `answerer` je Agent zu lockern; `Clarifications.pendingAnswerer` müsste dann mehrere offene Agenten liefern.

## Widerspruch während ein Planer-Lauf läuft
„Job wird mit neuem Verlauf neu begonnen“ ist vereinfacht: Ein schon laufender plan-Job wird nicht abgebrochen. Sein Plan entsteht, und weil der Widerspruch jünger ist als der Verlauf im Claim (`RoundEntry.objection` wird erst beim claim gelöscht), folgt in `awaiting-approval` einmal `replan`. Kostet im ungünstigen Fall einen Planer-Lauf. Ein Abbruch des laufenden Laufs bräuchte ein Ereignis `planning → planning`, das es im Workflow nicht gibt (Core-Änderung, eigene Entscheidung).

## Widerspruch nach der Freigabe
Wird nur mit einem Hinweis-Kommentar quittiert (`objection-late`), solange die Aufgabe `approved` oder `queued` ist. Ab `running` wird nicht mehr gelesen (Kosten des Abgleichs). Soll ein Widerspruch dort die Umsetzung stoppen, ist das eine eigene Entscheidung.

## Zusatz-Prompt und Skills
Der Worker liest Zusatz-Prompt, Skills und `invokeSkills` des Answerers aus `claim.agentOptions` (Agent-ID gesetzt), nie aus `prompts.*`/`skills.*`; es gibt für ihn keine alten Schlüssel. Hat ein Projekt keinen aktiven Answerer und der Standard-Agent der Rolle ist aus, verhält sich `auto` wie `ask`.

## SDK
Keine Änderung nötig: `Run.phase` `review` und die Art im Claim-Payload reichen (wie beim Lernlauf). Wünschenswert, aber nicht nötig: eine eigene `Run.phase` `answerer`, damit die Läufe-Liste die Rolle ohne Umweg über `run-agent.json` zeigt.
