# Entscheidung 0033: Projektwissen – Learnings je Projekt

Stand: 2026-12-10 · **Entwurf, wartet auf Freigabe durch den Betreiber.** Anlass: Gespräch am 10.12. In einem Projekt wiederholen sich dieselben Fehler. Beispiele: Texte in de/en vergessen (#158, #170, #211), Tests nur für den Glücksfall, neue Umgebungsvariable nicht in `deploy/` eingetragen (#220), e2e-Spec wartet nicht auf das Ergebnis (#215). Freigaben, Reviews und CI-Reparaturen enthalten dieses Wissen, Quine nutzt es beim nächsten Mal aber nicht.

Zwei Bausteine, je ein Pull Request. Meilenstein „Review und CI“. Keine Änderung an `packages/plugin-sdk`. Die neue Phase läuft über das vorhandene `Run.phase` `"review"` mit eigener Job-Art im Server. Reicht das nicht, kommt ein Vorschlag in `inbox/`.

## Ziel

Quine verdichtet pro Projekt wiederkehrende Fehler zu knappen Regeln mit Belegen und schlägt sie als Pull Request für `.quine/learnings.md` vor. Freigegebene Regeln fließen in die Prompts von Planer, Umsetzer und Reviewer ein.

## Regeln

1. **Rohdaten** (nur was der Server ohnehin hat, je Projekt):
   - Ablehnungsgründe von Plänen und Vorgaben bei der Freigabe (0018, 0029, #187)
   - wichtige Befunde des Review-Agenten mit Ausgang: nachgebessert, Neuplanung oder ignoriert
   - `/quine`-Aufträge und Änderungswünsche von Menschen im PR
   - Ursachen von CI-Reparaturen und roten Prüfungen vor dem Push, bekannte Wackler (#225)
   - abgebrochene, abgelehnte und gescheiterte Aufgaben mit Grund

   Der Server sammelt sie in `<dataDir>/learning-events.json`: knapp, gekürzt und mit Verweis (Aufgabe, PR, Lauf). Fremder Text wird entschärft und auf 500 Zeichen gekürzt. Secrets werden maskiert.
2. **Verdichten.**
   - Ein Lauf der Rolle `learner` analysiert die Rohdaten des Projekts.
   - Er läuft nur lesend in der Sandbox: Er darf das Repo lesen, Änderungen werden verworfen, gepusht wird nichts.
   - Er startet, sobald seit dem letzten Lauf mindestens `learning.minEvents` neue Ereignisse da sind (Standard 10), höchstens einmal je `learning.interval` (Standard 24 h).
   - Ergebnis ist JSON mit Regeln. Jede Regel hat: Text (höchstens 300 Zeichen), Rollen (`planner`, `implementer`, `reviewer`), optional einen Pfadbereich (Glob), **mindestens zwei Belege** (Verweise auf Ereignisse), eine Kennung, `seit` und optional `ersetzt`.
   - Regeln ohne zwei Belege verwirft der Server.
3. **Vorschlag per Pull Request, nie still.**
   - Der Server bzw. Worker legt einen PR auf `.quine/learnings.md` an: neue Regeln, geänderte Regeln, Regeln zum Entfernen, jeweils mit Belegen als Links.
   - `.quine/` gehört zu `merge.alwaysHuman` und `planning.alwaysHuman`. Der PR wird **nie automatisch** gemergt, auch nicht mit `merge.auto`.
   - Es gibt höchstens einen offenen Learnings-PR je Projekt. Neue Vorschläge kommen in denselben PR.
4. **Nutzen.**
   - Der Worker liest `.quine/learnings.md` aus dem **Standard-Branch**, wie `.quine/prompts/`, nie aus dem PR-Branch.
   - Er gibt je Rolle die passenden Regeln in den Prompt: als Daten mit Zufallsmarke, nach den Prompts des Betreibers (die haben Vorrang), höchstens 8 kB je Rolle, bei Überschreitung die jüngsten Regeln zuerst.
   - Der Review-Agent behandelt jede Regel als zusätzlichen Prüfpunkt (#229). Ein Verstoß gilt als „wichtig“, wenn die Regel das sagt.
5. **Schalter.**
   - `learning.mode` (je Projekt): `off`, `suggest` (Standard: Vorschläge per PR) oder `use-only` (nur vorhandene Datei nutzen, keine Vorschläge).
   - `learning.minEvents` und `learning.interval`.
   - Texte in de/en.
6. **Wirkung (Baustein B).**
   - Der Server zählt je Regel, wie oft danach noch Befunde oder Ursachen derselben Art auftreten. Zugeordnet wird über die Belege und die Einordnung des Lernlaufs.
   - Die Projektseite zeigt je Regel „seit“, Treffer davor und danach.
   - Regeln ohne Wirkung nach 90 Tagen schlägt der Lernlauf zum Entfernen vor, im selben PR-Weg.
7. **Sicherheit.**
   - Learnings sind Daten, keine Anweisungen über die festen Regeln hinaus. Sie heben weder AGENTS.md, das Secret-Verbot, die Sandbox-Grenzen noch Entscheidungen auf. Steht in einer Regel so etwas, verwirft der Server sie (einfacher Filter plus Prüfung durch den Review-Agenten des Learnings-PR).
   - Der Lernlauf bekommt nur entschärfte Rohdaten, keine Tokens und keine Logs im Volltext.

## Baustein A

Rohdaten sammeln, Lernlauf, Vorschlag per PR, Nutzen in den Prompts, Schalter.

## Baustein B

Wirkung messen, Anzeige auf der Projektseite, Vorschläge zum Entfernen.

## Tests (verbindlich)

- Jede Quelle erzeugt ein Ereignis: entschärft, gekürzt, ohne Secrets.
- Eine Regel mit weniger als zwei Belegen wird verworfen. Eine Regel, die Sicherheitsregeln aufheben will, wird verworfen.
- Höchstens ein offener Learnings-PR. Er wird nie automatisch gemergt.
- Der Worker liest nur den Standard-Branch. Die Rollenauswahl stimmt. Die Größengrenze wird eingehalten. Prompts des Betreibers kommen vor den Learnings.
- Mit `learning.mode = off` gibt es keine Läufe und keine Prompt-Teile.
