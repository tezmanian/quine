# Entscheidung 0022: Rote CI selbst reparieren, Änderungswünsche aus dem PR, Review-Agent

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: Bei #40, #47 und #76 war die CI des PR rot, und ein Mensch hat Ursache gesucht und behoben. Quine erfuhr davon nichts, weil es den PR nur abfragt, um den Merge zu erkennen. Die CI ist aber oft der einzige echte Test (Playwright und Docker laufen nicht in der Sandbox). Außerdem sollen Änderungswünsche aus dem PR-Review bei Quine ankommen, und ein zweiter Agent soll den PR vor dem Menschen prüfen können.

Drei Bausteine, je ein Pull Request, in dieser Reihenfolge. Meilenstein „Review und CI“.

## A. Rote CI selbst reparieren

**SDK-Änderung (hiermit freigegeben):**

```ts
export interface CheckRun {
  id: string;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "cancelled" | "timed_out" | "skipped" | "neutral" | "action_required";
  url?: string;
}

export interface ScmProvider {
  // … wie bisher …
  /** CI-Läufe zum Kopf-Commit eines PR. */
  getChecks?(repoUrl: string, number: number): Promise<{ headSha: string; runs: CheckRun[] }>;
  /** Log eines fehlgeschlagenen Laufs, nur das Ende (höchstens maxBytes). */
  getCheckLog?(repoUrl: string, checkId: string, opts: { maxBytes: number }): Promise<string>;
  /** Fehlgeschlagene Läufe eines PR einmal neu starten (gegen wackelige Tests). */
  rerunFailedChecks?(repoUrl: string, number: number): Promise<void>;
}

// WorkflowEvent bekommt "checks-failed": in-review → queued (immer, auch ohne Autopilot; der Plan bleibt freigegeben).
```

**GitHub-Plugin:** Check-Runs zum Kopf-Commit des PR; Logs über die Actions-API (Job-Log); Neustart über „Re-run failed jobs“. ANSI-Farben werden entfernt. Token-Recht „Actions: Read and write“ (Read für Logs, Write für den Neustart); fehlt es, kein Neustart, aber Logs, sofern lesbar. Tests mit msw.

**Ablauf im Server** (bei jeder Abfrage offener PRs, nur für PRs von Quine, Branch `quine/*`):

1. Sind alle Läufe zum Kopf-Commit abgeschlossen und mindestens einer `failure` oder `timed_out`, und wurde dieser Commit noch nicht behandelt:
   - **Erster Fehlschlag für diesen Commit:** einmal `rerunFailedChecks` (falls vorhanden), Ereignis im Verlauf der Aufgabe. Ist danach alles grün: erledigt.
   - **Immer noch rot:** Ist die Zahl der Reparaturen dieser Aufgabe kleiner als `ci.maxFixAttempts` (Einstellung je Projekt, Standard 2, 0 = aus), dann `checks-failed` → `queued`. Der neue build-Job bekommt im Payload `fix: { attempt, headSha, failures: [{ name, url, log }] }`.
   - **Grenze erreicht:** Kommentar im Ticket und im PR „CI ist nach <n> Reparaturen weiter rot, bitte ansehen“ (einmal je Commit), die Aufgabe bleibt `in-review`.
2. **Log-Auszug:** je fehlgeschlagenem Lauf höchstens 20.000 Zeichen. Bevorzugt der Bereich um die erste Zeile mit `FAIL`, `Error`, `error TS`, `✘`, `##[error]` (40 Zeilen davor, 160 danach), sonst das Ende. Höchstens 3 Läufe. Der Auszug ist fremder Text: Er kommt entschärft (wie Plan-Kommentare) und klar als Daten markiert in den Prompt.
3. Was behandelt ist (Commit, Neustart, Reparaturen je Aufgabe), merkt sich der Server in seinem Datenordner (wie `intake.json`), damit nach einem Neustart nichts doppelt passiert.

**Worker:** Ein build-Job mit `fix` klont den Branch `quine/<taskId>` mit dem Stand des PR (nicht neu vom Standard-Branch). Der Prompt lautet sinngemäß: „Der PR ist umgesetzt, aber die CI ist rot. Behebe die Ursache im Rahmen des freigegebenen Plans; ändere keine Tests, nur um sie grün zu machen, außer der Test selbst ist falsch, und sag das dann im Ergebnis.“ Commit und Push wie bisher, ohne Force. Der PR aktualisiert sich, die CI läuft neu, und der Server prüft wieder. Die Zusammenfassung des Laufs kommt als Kommentar in den PR.

## B. Änderungswünsche aus dem PR-Review

**SDK-Änderung (hiermit freigegeben):**

```ts
export interface ReviewFeedback {
  id: string;
  author: string;
  kind: "review" | "comment";   // Review mit Status oder einzelner Kommentar
  state?: "changes_requested" | "approved" | "commented";
  body: string;
  path?: string;
  line?: number;
  createdAt: IsoDate;
}
// ScmProvider:
listReviewFeedback?(repoUrl: string, number: number, opts?: { since?: IsoDate }): Promise<ReviewFeedback[]>;
```

1. **Auslöser:** ein Review mit Status „Changes requested“ auf einem PR von Quine, von jemandem, der freigeben darf. Das sind dieselben Regeln wie bei der Freigabe per Label: `approvers`, später die Rolle (#77).
2. **Inhalt:** der Text des Reviews und alle Zeilen-Kommentare dieses Reviews, je mit Datei und Zeile, entschärft und auf 20.000 Zeichen begrenzt.
3. **Weiter wie heute** über `requestChanges` (Ereignis `changes-requested`): In den Stufen „Vorschlag“ und „Halbautomatisch“ plant Quine neu, und der Plan kommt zur Freigabe ins Ticket; im Autopilot setzt es direkt um.
4. Jedes Review wird nur einmal verarbeitet (Merker im Datenordner). Kommentare von Quine selbst (Markierung) zählen nie.

## C. Review-Agent

1. **Einstellung je Projekt** `review.agent`: `off` | `advise` | `gate` (Standard `off`).
2. **Ablauf:** Nach `run-succeeded` und geöffnetem PR startet ein Job der Phase `review` (`Run.phase` kennt `review` schon). Er arbeitet mit dem Agent des Projekts auf dem Branch, **nur lesend**: Er darf keine Dateien schreiben, der Worker verwirft Änderungen und pusht nichts. Er prüft den PR gegen den freigegebenen Plan, die Entscheidungen in `docs/decisions`, `AGENTS.md`, Sicherheit und Tests.
3. **Ergebnis** in `.quine/review.json`: Befunde mit `severity` (`important` | `minor`), Datei, Zeile, Begründung. Es kommt als Kommentar in den PR (Markierung `review`) und in die Web-UI.
4. **`advise`:** nur der Kommentar. **`gate`:** Gibt es Befunde `important`, wirkt das wie ein Änderungswunsch aus B (einmal je Commit, höchstens einmal je Aufgabe ohne menschliches Zutun). Der Mensch entscheidet weiter über den Merge.
5. Für die Auswertung ist der Review-Lauf ein eigener Lauf mit Tokens und Dauer (für spätere Evals, #74).

## Dokumentation

SPEC.md und ARCHITECTURE.md (Ablauf in-review, neue SDK-Methoden, Einstellungen `ci.maxFixAttempts`, `review.agent`), README des GitHub-Plugins (Token-Rechte Actions und Pull requests).
