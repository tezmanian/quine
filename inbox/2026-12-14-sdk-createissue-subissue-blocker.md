# Vorschlag: `createIssue`, `addSubIssue`, `addBlocker` ins Plugin-SDK aufnehmen

Stand: 2026-12-14 (Entscheidung 0040, Baustein C). Betrifft `packages/plugin-sdk/src/index.ts` (`TrackerProvider`), das **nicht geändert** wurde. Ergänzt `inbox/2026-12-12-tracker-sdk-erweiterung.md`.

## Stand

Die Zerlegung großer Aufgaben (`apps/server/src/task-split.ts`) und das Schließen des Eltern-Tickets nutzen diese Methoden über den Type-Guard `trackerExtensions(provider)` aus `apps/server/src/tracker-extensions.ts`, ohne Typprüfung durch das SDK. `tracker-github-issues` setzt sie um. Zum Schließen verwendet der Server das vorhandene `setStatus(externalId, "done")`.

## Vorschlag

Optionale Methoden in `TrackerProvider`, Typen wie in `tracker-extensions.ts`:

```ts
createIssue?(project: string, input: {
  title: string; body: string; labels?: string[]; milestone?: string; type?: string;
  /** `quine:<art> <schlüssel>=<wert> …`; das Plugin hängt sie als HTML-Kommentar an den Text */
  marker?: string;
}): Promise<{ externalId: string; url: string }>;
addSubIssue?(parentExternalId: string, childExternalId: string): Promise<void>;
addBlocker?(externalId: string, blockerExternalId: string): Promise<void>;
/** Ticket des eigenen Kontos, dessen Text die Markierung enthält (Schutz vor Doppeltem nach einem Abbruch); nur lesend */
findIssueByMarker?(project: string, marker: string): Promise<{ externalId: string; url: string } | undefined>;
getMilestone?(externalId: string): Promise<string | undefined>;
```

Dazu aus dem früheren Vorschlag `capabilities`, `getNativeStatus` und `setNativeStatus` (das Schließen erkennt „Not planned“ über `getNativeStatus`).

## Semantik

- `createIssue` legt genau ein Ticket an; der Server entschärft Titel, Text und Labels vorher. Mit `marker` muss das Plugin den Marker nach der Entschärfung als `<!-- <marker> -->` anhängen; eine ungültige Form lässt den Aufruf scheitern.
- `findIssueByMarker` darf nur Tickets des eigenen Kontos liefern (der Marker allein beweist keine Herkunft) und passt auf den vollständigen Marker (`index=1` ist nicht `index=10`). Die Suche kann verzögert sein; maßgeblich ist der Fortschritt des Servers.
- `addSubIssue` und `addBlocker` sind wiederholbar: HTTP 422 („schon verknüpft“) gilt dem Server als erledigt.
- „Nicht vorhanden“ ist kein Fehler (`capabilities` = false oder `UnsupportedError`), die Funktion ist dann für das Projekt aus.

## Folgen für andere Tracker

- GitLab: Sub-Issues über Work-Item-Hierarchie, Blocker über Issue-Links `blocks`, Marker im Beschreibungstext, Suche über die Issue-Suche. Ein geschlossenes Issue hat keinen „Not planned“-Status; ohne `getNativeStatus` gilt ein geschlossenes, nicht gemergtes Teil als offen, das Eltern-Ticket wird dann nie automatisch geschlossen.
- Gitea: vermutlich `createIssue` und Abhängigkeiten, keine Sub-Issues (`subIssues: false` ⇒ keine Zerlegung).
- Jira: Sub-Tasks/Epics, Link-Typ „Blocks“, Workflow-Status mit Kategorie „Done“; „Not planned“ entspräche einer Auflösung (Resolution), nicht einem Status.

## Offene Frage

`setStatus(externalId, "done")` schließt im GitHub-Plugin als „completed“ und setzt das Label `quine:done`. Das SDK kennt kein „Ticket schließen mit Grund“. Quine schließt das Eltern-Ticket nie mit „not planned“; trotzdem wäre ein `close(externalId, reason: "completed" | "not_planned")` oder ein Grund an `setStatus` sauberer als die Zuordnung über den Aufgabenstatus. Entscheidung nötig, ob das ins SDK soll.
