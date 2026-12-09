# Entscheidung 0028: Abhängigkeiten – Schließgrund des Tickets und Ignorieren

Stand: 2026-12-09 · Entwurf, Freigabe durch den Betreiber steht aus. Anlass: #117/#144. Die Arbeit von #117 war über #125 gemergt, die Quine-Aufgabe aber abgebrochen. Alle davon abhängigen Aufgaben (#49, #118, #119, #120, #123, #130) hätten für immer gewartet, weil eine Abhängigkeit nur bei `done` als erfüllt gilt.

## SDK-Änderungen (mit Freigabe dieser Entscheidung freigegeben)

```ts
export interface TrackerBlocker {
  externalId: string;
  closed: boolean;
  /** Grund beim Schließen, wenn der Tracker ihn kennt (GitHub: state_reason). Fehlt er, gilt das Ticket nicht als erledigt. */
  closeReason?: "completed" | "not_planned";
}

export interface Task {
  // … wie bisher …
  /** Abhängigkeiten, die ein Mensch bewusst ignoriert (abgebrochener, abgelehnter oder fehlgeschlagener Blocker). */
  ignoredDependencies?: Id[];
}
```

`ignoredDependencies` speichert der Server mit der Aufgabe in der Datenbank (Storage-Plugin, Migration), nicht in `intake.json`: Abhängigkeiten gibt es auch bei Aufgaben ohne Ticket. Export/Import (0024) nehmen das Feld mit.

## Regeln

1. Eine Abhängigkeit ist erfüllt, wenn die blockierende Aufgabe `done` ist **oder** ihr Ticket mit `closeReason = "completed"` geschlossen ist **oder** sie in `ignoredDependencies` steht.
2. „Ignorieren“ ist nur erlaubt, wenn der Blocker `cancelled`, `rejected` oder `failed` ist. Recht wie Freigeben. Der Verlauf der Aufgabe vermerkt, wer wann ignoriert hat.
3. Geht ein Blocker in einen dieser Endzustände, schreibt Quine einmal einen Kommentar ins Ticket der wartenden Aufgabe („#117 wurde abgebrochen; in der Web-UI ignorieren oder Ticket als erledigt schließen“).
4. Ist eine Abhängigkeit durch Schließen oder Ignorieren erfüllt, gilt für einen schon vorhandenen Plan wie bisher die Prüfung auf veraltete Pläne.
