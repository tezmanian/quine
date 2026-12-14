# Offene Punkte: Zerlegung großer Aufgaben (Entscheidung 0040, Baustein A)

Stand: 2026-12-13. Betrifft `apps/server/src/task-split.ts` und Umgebung. `packages/plugin-sdk/src/index.ts` ist unverändert.

## 1. Zustand „zerlegt“ ohne SDK-Status

Das SDK kennt weder einen Task-Status „zerlegt“ noch ein Feld `split` am `Plan`. Umgesetzt (laut Festlegung bei der Freigabe): kein neuer Status. Die Aufgabe bleibt in dem Status, in den die Freigabe sie brachte (`queued` bzw. `approved`), „zerlegt“ ist **abgeleitet** (der freigegebene Plan hat einen Eintrag in `task-split.json`), der Scheduler vergibt keinen build-Job, die Ansicht hat `split`.

Folgen, über die ein Mensch entscheiden sollte:

- Die Aufgabe steht dauerhaft in `queued` (bei `suggest` in `approved`), bis Baustein C (#426) sie schließt. Andere Auswertungen nach Status (Board-Spalten, Statistiken, Ticket-Status-Abgleich `tickets.syncStatus`: „In progress“) zeigen sie daher als „wartet auf Bau“. Baustein B (web) sollte „zerlegt“ aus `split` ableiten.
- Vorschlag fürs SDK: ein Status `split` (oder `decomposed`) mit Übergängen `plan-approved` → `split` und Endzustand nach dem Schließen, sowie `Plan.split?`. Das wäre eine Änderung in `packages/plugin-sdk/src/index.ts` und `packages/core` und braucht eine Entscheidung.
- Die Datei `task-split.json` ist nicht Teil des Exports: Nach einem Import fehlt die Zerlegung, die Aufgabe würde gebaut. Entscheidung nötig: in den Export aufnehmen?

## 2. Zerlegung und Varianten

Mehrere Planer (Entscheidung 0036 C) schreiben nie eine Zerlegung: Bei Varianten gibt es kein Angebot, ein `split` wird abgelehnt. Soll der Variantenmodus Zerlegungen zulassen, müsste `PlanVariants` die Zerlegung je Variante führen.

## 3. Eltern-Ticket nur im Tracker

Zerlegt wird nur bei Aufgaben aus dem Tracker (es braucht das Eltern-Ticket für Sub-Issues). Chat-Aufgaben bekommen kein Angebot. Offen, ob Chat-Aufgaben später ein Eltern-Ticket im Tracker bekommen sollen.

## 4. Priorität der Teil-Tickets

Die Priorität des Eltern-Tickets wird als Label `quine-prio:<n>` weitergegeben (n = Priorität der Aufgabe). Das setzt voraus, dass das Projekt die Priorität aus diesen Labels liest (so ist es heute). Der Planer kann keine eigene Priorität je Teil vorschlagen.

## 5. Suche nach dem Marker

`findIssueByMarker` nutzt die Such-API von GitHub (`in:body`); neue Issues erscheinen dort mit Verzögerung. Maßgeblich bleibt die Fortschrittsdatei des Servers. Stürzt der Server nach dem Anlegen eines Tickets und vor dem Speichern des Fortschritts ab, und ist das Ticket noch nicht indiziert, entsteht beim Wiederholen ein Duplikat. Das Risiko ist klein und lässt sich nur mit einer Sperre im Tracker ganz ausschließen.

## 6. Noch nicht umgesetzt (Baustein C)

Baustein B (Anzeige zur Freigabe, Fortschritt auf Aufgabenseite und Board-Karte, „Zerlegt“ abgeleitet aus `split`) ist umgesetzt; der Fortschritt der Teile stammt aus den übernommenen Aufgaben (Abgleich über die Ticketnummer), Teile ohne übernommene Aufgabe zählen als offen. Offen: Schließen des Eltern-Tickets, Kosten-Summe, SDK-Vorschlag (C, siehe auch `inbox/2026-12-12-tracker-sdk-erweiterung.md`: dort fehlen noch `findIssueByMarker` und das Feld `marker` von `CreateIssueInput`).

### Nachtrag 2026-12-14 (Baustein C)

Erledigt: Schließen des Eltern-Tickets (`planning.split.closeParent`), Kosten-Summe (`usage.splitSummary`) und SDK-Vorschlag (`inbox/2026-12-14-sdk-createissue-subissue-blocker.md`, inklusive `findIssueByMarker` und `marker`). Baustein B (Web-UI) ist ebenfalls umgesetzt.

Folgen, die ein Mensch bewerten sollte:

- Die Eltern-Aufgabe wird über das Workflow-Ereignis `merged` nach `done` gebracht (aus `queued`/`approved` erlaubt, kein neuer Status). Auswertungen und Folgen von `merged` (z. B. Lernlauf, Statistik) sehen sie daher wie eine gemergte Aufgabe, obwohl es keinen PR gab.
- „Not planned“ wird nur über `getNativeStatus` des Trackers erkannt; Tracker ohne diese Methode schließen das Eltern-Ticket nie automatisch (fail closed), außer alle Teile sind als Aufgabe `done`.
