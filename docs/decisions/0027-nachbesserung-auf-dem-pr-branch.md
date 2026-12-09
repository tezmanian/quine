# Entscheidung 0027: Nachbesserung direkt auf dem PR-Branch (Konflikte, Kommentare, Review-Agent)

Stand: 2026-12-09 · freigegeben durch den Betreiber. Anlass: Nachtlauf vom 8./9.12. Vier PRs (#135–#138) standen am Morgen bereit, aber:

- Merge-Konflikte (#126, später #135/#138) kann Quine nicht selbst lösen; ein Mensch musste `main` in den Branch mergen.
- Auf Kommentare im PR reagiert Quine nicht. Nur ein Review „Changes requested“ wirkt (0022 B), und dann immer über einen **neuen Plan**, der auf Freigabe wartet.
- Der Review-Agent im Modus `gate` (0022 C) schickt die Aufgabe bei wichtigen Befunden ebenfalls über einen neuen Plan zurück. Nachts steht dann alles, bis jemand freigibt; solange die Aufgabe nicht `in-review` ist, läuft auch keine CI-Reparatur.

Kleine, klar umrissene Nachbesserungen brauchen keinen neuen Plan: Der freigegebene Plan gilt weiter. Dafür gibt es seit 0022 A schon den Weg „build-Job mit `fix` auf dem PR-Branch“. Diese Entscheidung verallgemeinert ihn.

Drei Bausteine, je ein Pull Request, in dieser Reihenfolge (B und C bauen auf A auf). Meilenstein „Review und CI“.

## Gemeinsam: Nachbesserungs-Lauf

1. **Ereignis** `fix-requested`: `in-review` → `queued`, der freigegebene Plan bleibt (wie `checks-failed`). Der build-Job bekommt `fix: { kind, … }` mit `kind` = `ci` (bisher) | `conflict` | `feedback` | `review-agent`.
2. **Worker:** klont den PR-Branch (wie bei `ci`), Prompt je `kind`. Fremder Text (Kommentare, Befunde, Log) kommt entschärft und als Daten markiert in den Prompt. Alle Prüfungen vor dem Push (0026/#114, Secrets, `checks.mode` aus #131) gelten unverändert; kein Force-Push.
3. **Grenze des Plans:** Verlangt eine Nachbesserung mehr, als der freigegebene Plan abdeckt (neue Funktion, andere Pakete, SDK, Sicherheitsregeln), ändert der Agent nichts und schreibt die Begründung nach `.quine/needs-plan.md`. Der Worker meldet das; der Server löst dann wie bisher `changes-requested` aus (neuer Plan zur Freigabe) und kommentiert im PR, warum.
4. **Obergrenze je Aufgabe:** `fix.maxRuns` (Projekt-Einstellung, Standard 6, 0 = keine automatischen Nachbesserungen außer CI nach `ci.maxFixAttempts`) zählt alle automatischen Nachbesserungen zusammen. Ist sie erreicht, kommentiert Quine im PR „bitte ansehen“ und bleibt `in-review`. Ein Mensch setzt den Zähler zurück, indem er selbst einen Auftrag per Kommentar gibt (B).
5. **Ergebnis:** Zusammenfassung des Laufs als Kommentar im PR (Markierung `fix`), bei `feedback` als Antwort mit Verweis auf den auslösenden Kommentar.

## A. Konflikte selbst lösen

**SDK-Änderung (hiermit freigegeben):**

```ts
export interface PullRequest {
  // … wie bisher …
  /** false = nicht mergebar wegen Konflikten mit dem Ziel-Branch; undefined = unbekannt (Hoster rechnet noch) */
  mergeable?: boolean;
}
```

1. **Auslöser:** Abfrage eines offenen PR in `in-review` mit `mergeable === false`, einmal je Kombination (Kopf-Commit, Kopf des Ziel-Branches). Einstellung `conflicts.autoResolve` (Projekt, `bool`, Standard an).
2. **Worker** (`kind: "conflict"`): Der **Worker** führt `git merge --no-ff origin/<Ziel>` selbst aus (kein Rebase). Ohne Konflikt: Merge-Commit, fertig, der Agent läuft gar nicht. Mit Konflikt: Der Agent löst die markierten Stellen im Sinn beider Seiten, ohne sonstige Änderungen; der Worker schließt den Merge-Commit ab.
3. **Ausnahme zu 0026:** Genau dieser eine Merge-Commit ist erlaubt, wenn sein zweiter Elternteil der vom Worker geholte Kopf des Ziel-Branches ist. Weitere Merges des Agents bleiben verboten. Die Secret-Prüfung umfasst alle Änderungen des Merges gegenüber dem ersten Elternteil.
4. Gelingt es nicht (Agent findet keine sinnvolle Lösung, Prüfung rot): kein Push, Kommentar im PR mit den Konfliktdateien.

## B. Aufträge per Kommentar im PR

1. **Auslöser:** Ein Kommentar im PR (Unterhaltung, Zeilen-Kommentar oder Review-Text), der mit `/quine` beginnt, von jemandem, der freigeben darf (Regeln wie 0022 B: `approvers`, `author_association` OWNER/MEMBER/COLLABORATOR). Beispiele: `/quine löse den Konflikt`, `/quine benenne fooBar in fetchBar um`, `/quine Test für den leeren Fall fehlt`. Kommentare ohne `/quine` bleiben Unterhaltung zwischen Menschen und lösen nichts aus.
2. Mehrere neue Aufträge seit dem letzten Lauf werden gesammelt zu **einem** Lauf (`kind: "feedback"`), je mit Autor, Datei/Zeile falls vorhanden, entschärft, zusammen höchstens 20.000 Zeichen. Jeder Kommentar wird nur einmal verarbeitet (Merker wie `reviews.json`); später bearbeitete Kommentare zählen nicht neu.
3. Ein Auftrag „Konflikt lösen“ bei nicht mergebarem PR wird zu `kind: "conflict"` (A), auch wenn `conflicts.autoResolve` aus ist.
4. **Reviews „Changes requested“** (0022 B): neue Projekt-Einstellung `review.changes` = `replan` (Standard, Verhalten wie heute) | `fix` (wie ein `/quine`-Auftrag; mit Rückfall auf einen neuen Plan nach Punkt 3 der Gemeinsamkeiten).
5. **SCM-Plugin:** `listReviewFeedback` liefert zusätzlich die Kommentare der Unterhaltung des PR (`kind: "comment"`, ohne Datei). Keine weitere SDK-Änderung.

## C. Review-Agent bessert direkt nach

1. `review.agent` bekommt den Wert `fix`: Befunde `important` lösen einen Nachbesserungs-Lauf aus (`kind: "review-agent"`) statt eines neuen Plans. Danach prüft der Review-Agent den neuen Commit erneut.
2. Höchstens `review.fixRounds` Runden je Aufgabe (Projekt, Standard 1). Bleiben danach wichtige Befunde, kommentiert Quine im PR und die Aufgabe bleibt `in-review`; der Mensch entscheidet.
3. `gate` bleibt wie in 0022 C (neuer Plan). `advise` und `off` unverändert.

## Sicherheit

- Wer Quine per Kommentar zum Pushen bringen kann, ist dieselbe Gruppe, die heute schon freigeben darf. Fremde Kommentare (ohne Recht) werden ignoriert und nicht beantwortet.
- Kommentartext ist fremder Text: Er wird entschärft, begrenzt und im Prompt als Daten markiert; er kann den Plan nicht erweitern (Punkt 3 der Gemeinsamkeiten) und keine Prüfung abschalten.
- Kommentare mit Quine-Markierung zählen nie.

## Dokumentation

SPEC.md (Ablauf in-review, `fix-requested`, Einstellungen `fix.maxRuns`, `conflicts.autoResolve`, `review.changes`, `review.fixRounds`, `review.agent = fix`, `/quine`-Aufträge), ARCHITECTURE.md, README des GitHub-Plugins (Kommentare der Unterhaltung, `mergeable`).

## Nachtrag (2026-12-09): Ereignis im SDK

Beim Plan zu #140 fiel auf: `WorkflowEvent` steht in `packages/plugin-sdk/src/index.ts`. **Hiermit freigegeben:** `WorkflowEvent` bekommt `"fix-requested"` (Kommentar: „Nachbesserung auf dem PR-Branch: in-review → queued, Entscheidung 0027“). `checks-failed` bleibt für bestehende Daten und Ereignisse gültig; neue CI-Reparaturen nutzen `fix-requested` mit `fix.kind = "ci"`.

Den Schlüssel „Kopf des Ziel-Branches“ aus Baustein A, Punkt 1 muss der Server nicht kennen: Es genügt der Kopf-Commit des PR (aus `getChecks`). Ist der PR nach einem Konfliktlauf mit demselben Kopf weiter nicht mergebar, versucht Quine es nicht erneut, sondern kommentiert „bitte ansehen“; ein `/quine`-Auftrag (B) startet einen neuen Versuch. Findet der Worker beim Merge nichts zu tun („Already up to date“), endet der Lauf ohne Push als Erfolg.
