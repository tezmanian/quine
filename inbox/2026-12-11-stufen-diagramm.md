# Stufen-Diagramm je Aufgabe – Fragen zum Entwurf

Entwurf: `docs/design/aufgabe-stufen.html` (Artboard „Aufgabe – Stufen“). Das Label `quine` wird erst nach Freigabe gesetzt; die Umsetzung (task-stages.ts, Komponente, Texte, Doku) startet danach.

## Fragen

1. **Ersetzen oder ergänzen?** Vorschlag: Das Diagramm ergänzt `TaskSteps` und ersetzt es nicht, damit die e2e-Tests und `data-testid` unberührt bleiben. Ersetzen später in einem eigenen PR.
2. **Klick-Ziel:** Vorschlag `/tasks/<id>#run-<runId>` (Anker im Verlauf, in `task-timeline.tsx` ergänzen). Reicht das, oder soll eine eigene Lauf-Ansicht geöffnet werden?
3. **Stufen ohne Bezug:** „übersprungen“ anzeigen (Vorschlag) oder ausblenden?
4. **Schmale Bildschirme:** Nur die Liste zeigen und das SVG ausblenden (Vorschlag)?

## Datenlücken (Vorschlag, plugin-sdk bleibt unverändert)

- Der Server liefert keine PR-Gruppe (0039, Baustein B/C). Bis dahin ein Unterknoten aus `pullRequest`; `prGroup?` optional in `lib/types.ts`.
- Kein CI-/Merge-Status je PR und keine Schleifenzähler direkt: Zähler werden aus der Anzahl der Läufe je Phase geschätzt. Besser wäre ein Feld mit Zählern und Status je Repo in der Aufgaben-Ansicht des Servers.
