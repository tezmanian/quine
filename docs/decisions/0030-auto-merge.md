# Entscheidung 0030: Automatisch mergen (Auto-Merge)

Stand: 2026-12-09 · freigegeben durch den Betreiber (9.12., 18:31). Anlass: Ziel „planen, bauen, mergen ohne viel manuellen Eingriff“. Planen und Bauen laufen im Autopilot schon ohne Menschen (mit dem Qualitätstor aus 0029 C), Reparaturen ebenfalls (0022 A, 0027). Gemergt hat bisher immer ein Mensch.

Ein Baustein, ein Pull Request. Meilenstein „Review und CI“. Setzt 0029 C nicht voraus, ist aber erst zusammen damit sinnvoll.

## SDK-Änderungen (hiermit freigegeben)

```ts
export interface ScmProvider {
  // … wie bisher …
  /** PR mergen (Squash). Scheitert, wenn der Kopf nicht mehr `expectedHeadSha` ist. Gibt den Merge-Commit zurück. */
  mergePullRequest?(repoUrl: string, number: number, opts: { method: "squash"; expectedHeadSha: string; title?: string }): Promise<{ sha: string }>;
  /** Geänderte Dateien eines PR (Pfade, höchstens die ersten 3000). */
  listPullRequestFiles?(repoUrl: string, number: number): Promise<string[]>;
  /** CI-Läufe zu einem Commit (z. B. dem Merge-Commit auf dem Standard-Branch). */
  getCommitChecks?(repoUrl: string, sha: string): Promise<CheckRun[]>;
}
```

## Regeln

1. **Einstellung je Projekt** `merge.auto` (`bool`, Standard aus). Dazu `merge.maxPerDay` (`int`, 0–50, Standard 10) und `merge.alwaysHuman` (Glob-Liste; Standard wie `planning.alwaysHuman` aus 0029 C).
2. **Voraussetzungen**, alle zusammen, geprüft bei der Abfrage offener PRs (Aufgabe `in-review`):
   - alle CI-Läufe zum Kopf-Commit abgeschlossen und erfolgreich (`success`, `skipped`, `neutral`);
   - der Review-Agent hat den Kopf-Commit geprüft und **keinen** wichtigen Befund gemeldet (ist `review.agent = off`, gibt es keinen Auto-Merge);
   - es gibt keinen offenen Änderungswunsch (Review „Changes requested“ ohne spätere Freigabe) und keinen unerledigten `/quine`-Auftrag;
   - der PR ist mergebar und **aktuell zum Standard-Branch** (der Standard-Branch ist Vorfahre des Kopfes). Ist er nicht aktuell, stellt der Server einen Nachbesserungs-Lauf `fix.kind = "conflict"` ein (0027 A: der Worker merged den Standard-Branch selbst, ohne Konflikt ohne Agent) und wartet auf die neue CI;
   - keine geänderte Datei passt auf `merge.alwaysHuman` (Liste über `listPullRequestFiles`, bei mehr als 3000 Dateien nie automatisch);
   - das Tageslimit `merge.maxPerDay` ist nicht erreicht, das Projekt ist nicht pausiert.
3. **Mergen:** Squash über `mergePullRequest` mit `expectedHeadSha` = geprüfter Kopf. Immer nur **ein** Auto-Merge gleichzeitig je Projekt; danach werden andere PRs erst nach ihrer neuen CI gemergt (sie sind dann nicht mehr aktuell, siehe oben).
4. **Nachher:** Der Server beobachtet die CI des Merge-Commits auf dem Standard-Branch (`getCommitChecks`). **Ist sie rot**, pausiert er das Projekt (`project.paused`), legt im Tracker ein Ticket „main ist nach Auto-Merge von #N rot“ mit Verweis auf die Läufe an (oder, ohne Tracker, einen Eintrag im Verlauf und eine Meldung in der Web-UI) und merged nichts mehr, bis ein Mensch fortsetzt. Kein automatischer Revert.
5. **Nachvollziehbar:** Kommentar im PR „Automatisch gemergt (CI grün, Review ohne wichtige Befunde, Kopf …)“, Verlauf der Aufgabe, Akteur `system`.
6. **Rechte:** Das Token braucht wie bisher Contents und Pull requests „Read and write“. Schutzregeln des Branches gelten weiter; verhindern sie den Merge, kommentiert Quine einmal je Kopf und wartet auf einen Menschen.

## Dokumentation

SPEC.md (Ablauf nach `in-review`, Einstellungen, Sicherheitsnetz), ARCHITECTURE.md, README des GitHub-Plugins (Merge-API, Dateien, Checks je Commit), `docs/betrieb.md` (Empfehlung: erst mit 0029 C und `checks.mode = enforce` einschalten).
