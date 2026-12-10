# Entscheidung 0031: Sicherungs-Branches `quine-wip/*` aufräumen, mit Frist

Stand: 2026-12-10 · freigegeben durch den Betreiber (10.12., 09:33: „ja passt, wir sollten aber ein delay einbauen“). Anlass: #67. Den Branch `quine-wip/<taskId>` löscht heute nur der Worker am Ende eines Laufs (#40). Wird eine Aufgabe abgebrochen, während kein Job läuft, oder wird ein PR ohne Worker geschlossen, bleibt der Branch liegen. Im Repo liegen solche Reste schon seit Tagen.

Ein Baustein, ein Pull Request. Meilenstein „Sicherheit und Sicherung“.

## SDK-Änderungen (hiermit freigegeben)

```ts
export interface ScmProvider {
  // … wie bisher …
  /** Löscht einen Branch. Idempotent: ein fehlender Branch gilt als gelöscht. Nur für `quine-wip/*` (Entscheidung 0031). */
  deleteBranch?(repoUrl: string, branch: string): Promise<void>;
  /** Branches mit diesem Präfix, mit Datum des letzten Commits; höchstens 1000 (Entscheidung 0031). */
  listBranches?(repoUrl: string, prefix: string): Promise<{ name: string; committedAt?: string }[]>;
}
```

Beide Methoden sind optional. Ein SCM-Plugin ohne sie räumt nicht auf; der Server meldet das einmal beim Start (Warnung, kein Fehler).

## Regeln

1. **Nur `quine-wip/*`.** Server und Plugin prüfen den Namen streng (`^quine-wip/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$`, wie `assertWipRef` im Worker). Alles andere (`main`, `quine/<id>`, `quine-wip/../x`) wird abgelehnt, nie gelöscht.
2. **Mit Frist, nicht sofort.** Der Server löscht nicht beim Abbruch oder beim Merge selbst, sondern in einem **täglichen Abgleich** (einmal kurz nach dem Start, dann alle 24 h). Ein Branch wird gelöscht, wenn:
   - die Aufgabe `done`, `cancelled` oder `rejected` ist und dieser Status seit mindestens `snapshot.retentionDays` Tagen besteht (Standard **7**);
   - die Aufgabe `failed` ist und seit mindestens `snapshot.retentionDaysFailed` Tagen so steht (Standard **30**). Eine gescheiterte Aufgabe lässt sich neu starten und setzt auf dem Zwischenstand auf; deshalb die längere Frist;
   - es zu dem Branch keine Aufgabe gibt (verwaist) und sein letzter Commit älter als `snapshot.retentionDays` ist. Ohne Datum wird nicht gelöscht.
3. **Nie löschen**, solange die Aufgabe nicht in einem dieser Endzustände steht oder für sie ein Job wartet oder läuft. Wird eine Aufgabe innerhalb der Frist neu gestartet, beginnt die Frist danach neu.
4. **Der Worker bleibt, wie er ist:** Er löscht am Ende eines erfolgreichen Laufs weiter selbst. Doppeltes Löschen schadet nicht (idempotent).
5. **Patch bleibt:** Der Patch gescheiterter Läufe liegt beim Server (0019) und ist vom Löschen des Branches nicht betroffen.
6. **Einstellungen** (Abschnitt „Sicherung“, je Projekt und global): `snapshot.retentionDays` (int, 1–365, Standard 7), `snapshot.retentionDaysFailed` (int, 1–365, Standard 30), `snapshot.cleanup` (bool, Standard an). Mit `snapshot.cleanup = aus` wird nichts gelöscht. Texte in `de.json` und `en.json`.
7. **Sichtbarkeit:** Jedes Löschen steht im Log des Servers (Branch, Aufgabe, Grund). Fehler beim Löschen (fehlende Rechte, Netz) werden gewarnt, einmal je Branch und Tag, und ändern keinen Zustand einer Aufgabe.
8. **Rechte:** Das GitHub-Token braucht „Contents: Read and write“ (hat es schon, weil Quine pusht). Ist ein Branch geschützt, gilt das als Fehler nach Regel 7.

## Tests (verbindlich)

- scm-github: `deleteBranch` löscht den Ref, 404/422 gelten als Erfolg, fremde Namen werden abgelehnt; `listBranches` mit Paginierung, Grenze und Commit-Datum.
- Server: Frist bei `done`/`cancelled`/`rejected` (6 Tage: bleibt, 7 Tage: weg), längere Frist bei `failed`, Neustart setzt die Frist zurück, wartender/laufender Job verhindert das Löschen, verwaister Branch mit und ohne Datum, `snapshot.cleanup = aus`, Plugin ohne die Methoden, Fehler beim Löschen ändern nichts.
