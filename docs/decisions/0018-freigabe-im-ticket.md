# Entscheidung 0018: Plan im Ticket, Freigabe per Label

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: Seit der Ticket-Annahme (#17) kommen Aufgaben aus GitHub Issues. Für die Freigabe muss man bisher in die Web-UI wechseln. Das Ticket soll der Ort sein, an dem man den Plan liest und entscheidet.

Zwei Bausteine, je ein Pull Request, in dieser Reihenfolge.

## Baustein A: Plan ins Ticket (nur Server)

1. Wartet eine Aufgabe aus dem Tracker auf Freigabe (`awaiting-approval`), schreibt der Server **den Plan als Kommentar** ins Ticket. Dieser Kommentar ersetzt den bisherigen Kommentar „Freigabe nötig: …“.
2. **Inhalt** (Markdown):
   - Überschrift „Plan zur Freigabe“
   - Zusammenfassung
   - Schritte (nummeriert)
   - Betroffene Dateien
   - Tests
   - Risiken
   - Link zur Aufgabe in der Web-UI (`QUINE_WEB_PUBLIC_URL`)
   - Anleitung: „Freigeben: Label `quine:freigeben` setzen. Ablehnen: erst einen Kommentar mit dem Grund schreiben, dann Label `quine:ablehnen` setzen.“ Diese Anleitung erscheint erst mit Baustein B. Bis dahin steht dort nur der Link.
3. **Unsichtbare Markierung:** Jeder Kommentar, den Quine schreibt (auch PR-Link und Hinweise), endet mit `<!-- quine:<art> task=<taskId> plan=<planId> -->`. So erkennt Quine seine eigenen Kommentare. Das ist nötig, weil Quine mit demselben GitHub-Konto schreibt wie der Mensch.
4. **Fremder Text wird entschärft:** Der Plan stammt vom Agent, der das Issue gelesen hat.
   - `@name` wird zu `@​name` (keine Benachrichtigungen).
   - `#123` und Links bleiben.
   - HTML-Kommentare im Plan werden entfernt, damit niemand eine Markierung aus Punkt 3 fälschen kann.
5. **Länge:** höchstens 60.000 Zeichen (GitHub erlaubt 65.536). Darüber wird gekürzt, mit Hinweis und Link zur Web-UI.
6. **Neuer Plan nach Ablehnung:** Er wird als neuer Kommentar geschrieben, die alten bleiben stehen. Je Plan gibt es genau einen Kommentar; das ist wie bisher über die Warteschlange in `intake.json` gesichert.
7. Ohne SDK-Änderung: `TrackerProvider.comment` reicht.

## Baustein B: Freigabe und Ablehnung per Label

**SDK-Änderung (hiermit freigegeben).** Optionale Methoden, also rückwärtskompatibel:

```ts
export interface TrackerComment {
  id: string;
  author: string;      // Login beim Tracker
  body: string;
  createdAt: IsoDate;
}

export interface TrackerLabelEvent {
  label: string;
  actor: string;       // Login beim Tracker
  action: "added" | "removed";
  at: IsoDate;
}

export interface TrackerProvider {
  // … wie bisher …
  /** Kommentare eines Tickets, optional nur ab `since` (für Ablehnungsgründe). */
  listComments?(externalId: string, opts?: { since?: IsoDate }): Promise<TrackerComment[]>;
  /** Wer hat wann welches Label gesetzt oder entfernt (für Freigaben per Label). */
  listLabelEvents?(externalId: string, opts?: { since?: IsoDate }): Promise<TrackerLabelEvent[]>;
}
```

Hat ein Tracker diese Methoden nicht, gibt es für ihn keine Freigabe per Label. Der Server meldet das einmal im Log, nicht bei jedem Durchlauf.

**GitHub-Plugin:** `listComments` über `issues.listComments` (mit `since`), `listLabelEvents` über `issues.listEvents` (nur `labeled` und `unlabeled`). Beide mit Seitenumbruch, Zeitlimit und Fehlern wie bisher. Token-Recht „Issues: Read“ reicht. Tests mit msw.

**Ablauf im Server (bei jedem Durchlauf der Ticket-Annahme):**

1. Für jedes abgefragte Issue mit dem Label `quine:freigeben` oder `quine:ablehnen`, dessen Aufgabe auf Freigabe wartet. Weil Labels `updatedAt` verschieben, liefert `listIssues` mit `since` solche Issues ohnehin wieder.
2. **Gilt das Label?** Es zählt nur ein `added`-Ereignis dieses Labels **nach** dem Zeitpunkt des aktuellen Plans (`plan.createdAt`). Ein Label, das vor einem neuen Plan gesetzt wurde, gibt den neuen Plan nicht frei.
3. **Wer darf?** Die Konfiguration des Tracker-Plugins bekommt `approvers` (Logins, Standard leer).
   - Leer: Jeder darf, der auf GitHub Labels setzen kann. Dafür braucht man auf GitHub mindestens Triage-Rechte. Das steht deutlich in der Anleitung.
   - Gesetzt: Nur diese Logins dürfen. Ein Label von jemand anderem wird ignoriert. Quine kommentiert einmal „@… darf nicht freigeben“ (hier bewusst mit Benachrichtigung) und entfernt das Label.
   - Später werden Freigaben an die Benutzer und Rollen aus Entscheidung 0017 gekoppelt.
4. **Freigeben:** `approvePlan` mit `by: "github:<login>"`. Die Aufgabe geht weiter wie bei einer Freigabe in der UI. Bei Automatisierung `suggest` startet die Freigabe per Label den Lauf gleich mit, weil das Label eine bewusste Handlung im Ticket ist.
5. **Ablehnen:** Der Grund ist der jüngste Kommentar desselben Logins nach dem Plan-Kommentar, ohne Quine-Markierung. Dann `rejectPlan` mit `by: "github:<login>"` und diesem Grund (auf 10.000 Zeichen begrenzt). Gibt es keinen solchen Kommentar, kommentiert Quine „Bitte zuerst den Grund als Kommentar schreiben, dann das Label erneut setzen“, entfernt das Label und tut sonst nichts.
6. **Label entfernen:** Der Server ruft `setStatus` mit dem aktuellen Status auf. Das GitHub-Plugin entfernt dabei ohnehin alle anderen `quine:`-Labels. Nach einer gültigen Freigabe oder Ablehnung geschieht das durch den Statuswechsel von selbst. Dafür braucht es keine weitere SDK-Methode.
7. Gleichzeitig `quine:freigeben` und `quine:ablehnen`: Es zählt das jüngere Ereignis.
8. Aufgabe nicht in `awaiting-approval`: Das Label wird entfernt (über `setStatus`), sonst passiert nichts.
9. Fehler des Trackers: `server.error`, nächster Durchlauf versucht es erneut. Eine Entscheidung wird nie doppelt angewendet; `approvePlan` und `rejectPlan` prüfen den Zustand in der Transaktion.

**Grenze, die bleibt:** Quine schreibt mit dem GitHub-Konto des Betreibers. Freigaben über die Label-Ereignisse sind daher nur so sicher wie die Regel „Quine setzt nie `quine:freigeben` oder `quine:ablehnen`“. Das sichert ein Test ab. Ein eigenes Bot-Konto oder eine GitHub App für Quine ist eine spätere Entscheidung.

## Dokumentation

SPEC.md (Ablauf der Ticket-Annahme), ARCHITECTURE.md (Kommentarformat, Markierung, Label-Regeln, `approvers`), README des GitHub-Plugins (benötigte Rechte, Labels).
