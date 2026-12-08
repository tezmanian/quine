# Review-Agent (Entscheidung 0022, Baustein C): offene Punkte

Neuauflage von #82. Umgesetzt nach `docs/decisions/0022-review-und-ci.md`, Baustein C. Die folgenden Punkte brauchen eine Entscheidung oder liegen außerhalb des Auftrags.

## 1. Befunde haben im SDK kein Feld am Lauf

`Run` hat kein Feld für Befunde, und `packages/plugin-sdk` darf nicht geändert werden. Der Server legt die Ergebnisse deshalb in `<QUINE_DATA_DIR>/review-agent.json` ab (je Lauf: Commit, Zeit, Befunde, Hinweis) und liefert sie über `GET /api/runs/:id/review`.

Vorschlag für später (additiv, rückwärtskompatibel):

```ts
interface ReviewFinding { severity: "important" | "minor"; file: string; line?: number; reason: string }
interface Run { /* … */ review?: { commit: string; findings: ReviewFinding[]; notice?: string } }
```

Dann entfällt die eigene Ablage, und Export/Import (Entscheidung 0024) sieht die Ergebnisse ohne Sonderweg.

## 2. Export und Import kennen `review-agent.json` nicht

`ExportService` nimmt `intake.json`, `ci.json` und `reviews.json` auf, `review-agent.json` (Merker `pending`/`reviewed`/`gated`/`gateRequests` und die Ergebnisse der Läufe) aber nicht. Nach einem Import könnten einmal bereits geprüfte Commits erneut geprüft werden, und ein schon ausgelöstes Gate wäre vergessen. Der Auftrag enthält den Export nicht; ein eigener Baustein sollte `ReviewAgent.exportState` ergänzen (Muster `CiRepair.exportState`) oder Punkt 1 umsetzen.

## 3. Commit-Wechsel während eines laufenden Reviews

Pusht ein Lauf (CI-Reparatur, Änderungswunsch) einen neuen Commit, verlässt die Aufgabe `in-review` (`checks-failed` bzw. `changes-requested`), und der Server bricht den laufenden Review ab. Es bleibt der seltene Fall, dass ein Push ohne Statuswechsel den Branch weiterbewegt (z. B. ein Mensch pusht von Hand auf `quine/<Aufgabe>`): Der Worker prüft dann den aktuellen Stand und meldet das im Live-Log, der Server ordnet das Ergebnis aber dem Commit des Auftrags zu. Ein Gate kann dann auf einem Befund beruhen, der schon behoben ist. Bewusst nicht gelöst; ein späterer Baustein könnte den Kopf-Commit des Klons mit `complete` melden und das Ergebnis verwerfen, wenn er abweicht.

## 4. Fehlerbehandlung von `requestChanges` bei 409 in Baustein B

`ReviewFeedbackIntake.request` (Baustein B) prüft `error instanceof ApiError && error.status === 409`. Ein unerlaubter Übergang wirft aber `InvalidTransitionError` aus `@quine/core` (wird erst in `toHttpError` zu HTTP 409). Der Merker bleibt dort deshalb nicht stehen, sondern wird zurückgenommen, und die nächste Abfrage versucht es erneut (harmlos, weil die Aufgabe dann nicht mehr `in-review` ist, aber nicht wie beschrieben). Im Review-Agent (Baustein C) sind beide Fehlerarten behandelt. In B nicht geändert, weil außerhalb des Auftrags.

## 5. Einstellung und Kosten

Ein Review-Lauf belegt einen Platz in `maxParallelRuns` des Projekts und verbraucht Agent-Tokens. Die Tokens stehen in den `usage`-Ereignissen des Laufs (für spätere Auswertungen). Eine eigene Obergrenze für Review-Läufe je Projekt gibt es nicht; sie wäre ein Vorschlag, falls Reviews Builds verzögern.
