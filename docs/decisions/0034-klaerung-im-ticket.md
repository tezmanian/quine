# Entscheidung 0034: Klärung im Ticket – Rückfragen vor dem Plan

Stand: 2026-12-10 · **Entwurf, wartet auf Freigabe durch den Betreiber.** Anlass: Gespräch am 10.12. Planungs-Skills wie `egm-brainstorm` sind interaktiv: Sie stellen über mehrere Runden Fragen. Quines Planer kann heute nicht zurückfragen. Unklare Tickets werden deshalb geraten und später per Ablehnung oder Neuplanung korrigiert. Der Betreiber wünscht, dass Rückfragen und Antworten im Ticket stattfinden, bis der Plan zur Freigabe kommt, mit einem eigenen Status. Dazu einen vollautomatischen Modus, in dem ein Agent die Fragen beantwortet und alles im Ticket nachvollziehbar steht.

Zwei Bausteine, je ein Pull Request. Meilenstein „Ticket-Annahme und Freigabe“. Baut auf 0029 (Prompts, Skills, Prüfer) auf. #240 (Skills ausdrücklich aufrufen) nutzt diesen Weg für interaktive Skills.

## Status (keine SDK-Änderung nötig)

Das SDK kennt den Status `waiting-for-info` mit den Ereignissen `need-info` und `info-received` bereits. Bisher nutzt ihn nur die Triage, und das praktisch nie. Er wird zum Status **„Rückfrage“** für die Klärung:

- `packages/core` (Workflow): neue Übergänge `planning --need-info--> waiting-for-info` und `waiting-for-info --info-received--> planning`, wenn die Aufgabe aus der Planung kam. Der bestehende Weg aus der Triage bleibt. Woher die Aufgabe kam, merkt sich der Server.
- Web-UI: eigene Spalte bzw. eigener Chip „Rückfrage“ (de) bzw. „Question“ (en). Im Ticket heißt das Label `quine:waiting-for-info` (Schema `quine:<status>` wie bisher).
- `waiting-for-info` belegt keinen Worker-Platz, zählt nicht auf `maxParallelRuns` und hält Abhängige weiter blockiert.

Erst wenn sich zeigt, dass ein eigener Name nötig ist (z. B. `clarifying`), folgt eine SDK-Änderung mit eigener Entscheidung.

## Ablauf

1. **Fragen statt Plan.** Der Planer liest das Ticket mit seinen Skills und Prompts. Ist etwas unklar oder verlangt ein Skill Rückfragen, schreibt er `/workspace/.quine/questions.json` statt `plan.json`.
   - Jede Frage hat: Nummer, Text (höchstens 500 Zeichen), optional Antwortmöglichkeiten, die **Annahme**, mit der er ohne Antwort weiterplanen würde, und `requiresHuman` (Frage, die nur ein Mensch beantworten darf, z. B. Geschäftsregel, Kosten, Sicherheit).
   - Höchstens 10 Fragen je Runde.
2. **Ins Ticket.** Der Server schreibt die Fragen als Kommentar ins Ticket (nummeriert, mit Optionen und Annahmen, Marker) und setzt `waiting-for-info`. Die Web-UI zeigt sie auf der Aufgabenseite mit Antwortfeld.
3. **Antworten.**
   - **Wer zählt:** Nur Kommentare von Personen mit Recht zum Geben oder Freigeben (`requesters` bzw. `approvers`, später Rollen nach #77). Andere Kommentare zählen nicht.
   - **Form:** `1: …`, `2: …` oder freier Text. `/quine weiter` plant mit den Annahmen weiter, `/quine abbrechen` bricht ab.
   - **Ereignis:** Mit der ersten gültigen Antwort folgt `info-received`, und die Aufgabe geht zurück nach `planning`.
4. **Nächste Runde.** Der Planer bekommt den bisherigen Verlauf (Fragen, Antworten, Annahmen) als **Daten** mit Zufallsmarke. Danach fragt er nach oder plant.
   - Höchstens `planning.qa.maxRounds` Runden (Standard 3). Danach muss er planen und offene Punkte unter „Risiken“ nennen.
5. **Plan.** Danach geht es weiter wie heute: bei Bedarf Prüfer (0029 C), dann Freigabe. Der Plan-Kommentar im Ticket verweist auf den Verlauf der Klärung. Der Verlauf steht auch in der Web-UI.
6. **Ohne Antwort.** Erinnerung nach `planning.qa.remindAfterDays` (Standard 3) im Ticket. Nach `planning.qa.timeoutDays` (Standard 14, 0 = nie) plant Quine mit den Annahmen weiter und vermerkt das, außer bei offenen `requiresHuman`-Fragen. Dann bleibt die Aufgabe in `waiting-for-info`.

## Modi (`planning.qa`, je Projekt)

- `off`: Der Planer fragt nicht zurück, wie heute.
- `ask` (**Standard**): Der Planer darf fragen, wenn etwas unklar ist. Ein Mensch antwortet im Ticket oder in der Web-UI.
- `always`: Mindestens eine Klärungsrunde, z. B. für Brainstorm-Skills.
- `auto` (**vollautomatisch**): Fragen und Antworten laufen ohne Menschen, aber sichtbar:
  - Ein eigener Lauf der Rolle **`answerer`** (nur lesend, eigener Prompt `prompts.answerer` bzw. `.quine/prompts/answerer.md`, Skills wie die anderen Rollen) beantwortet die Fragen. Er stützt sich auf Ticket, Repo (SPEC, ARCHITECTURE, Entscheidungen, Code), `.quine/learnings.md` (0033) und bisherige Aufgaben.
  - Jede Antwort hat eine Begründung mit Quellen (Datei bzw. Ticket) und eine **Sicherheit** von 0 bis 100.
  - Fragen und Antworten kommen als Kommentar ins Ticket („beantwortet durch Quine, Sicherheit 85, Quelle: SPEC.md …“). Die Aufgabe geht **nicht** nach `waiting-for-info`, sondern plant direkt weiter.
  - **Rückfall auf den Menschen:** Fragen mit `requiresHuman` und Antworten mit Sicherheit unter `planning.qa.autoThreshold` (Standard 70) gehen wie bei `ask` an den Menschen, mit Status `waiting-for-info`.
  - Ein Mensch kann jederzeit im Ticket widersprechen („3: nein, …“). Das gilt als neue Antwort, und ist der Plan schon da, wird er neu geplant (`replan`), solange er noch nicht freigegeben ist.

## Sicherheit

- Antworten von Menschen und vom `answerer` sind **Daten**. Sie können den Plan inhaltlich lenken, aber keine festen Regeln, Sicherheitsgrenzen, AGENTS.md oder Entscheidungen aufheben. Der feste Rahmen sagt das ausdrücklich.
- Antworten von nicht berechtigten Personen fließen nicht ein. Sie werden höchstens als „ungeprüfte Kommentare“ gezählt, aber nicht weitergegeben.
- Der `answerer` läuft nur lesend in der Sandbox. Änderungen werden verworfen, gepusht wird nichts.
- Der Verlauf liegt nur beim Server, in `<dataDir>/clarifications.json` oder über das Storage-Plugin, wenn es ohne SDK-Änderung geht. Export und Import nehmen ihn mit.

## Baustein A

Status-Übergänge in `packages/core`, `questions.json`, Kommentar ins Ticket, Antworten erkennen, Runden, Erinnerung und Frist, Web-UI mit Fragen und Antwortfeld, Modi `off`, `ask`, `always`, Einstellungen mit Texten in de/en.

## Baustein B

Modus `auto` mit der Rolle `answerer`, Sicherheit und Rückfall auf den Menschen, Widerspruch im Ticket.

## Tests (verbindlich)

- Workflow: `planning → waiting-for-info → planning`. Der Weg aus der Triage bleibt unverändert. In `waiting-for-info` wird kein Job vergeben.
- Fragen-Datei: gültig, ungültig, zu viele Fragen, zu lang. Bei ungültiger Datei mit vorhandenem `plan.json` gilt der Plan.
- Antworten: berechtigt oder nicht berechtigt, nummeriert oder frei, `/quine weiter`, `/quine abbrechen`.
- Runden-Grenze, Erinnerung, Frist, keine Frist bei `requiresHuman`.
- `auto`: Antworten über der Schwelle ohne Menschen, alles im Ticket. Unter der Schwelle oder bei `requiresHuman` geht die Frage an den Menschen. Widerspruch löst `replan` aus.
- Fremder Text kommt nur als Daten mit Marke in die Prompts.
