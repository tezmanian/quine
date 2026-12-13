# Vorschlag: Zusatzmethoden für Tracker ins Plugin-SDK aufnehmen

Stand: 2026-12-12. Betrifft `packages/plugin-sdk/src/index.ts` (`TrackerProvider`), das nicht geändert wurde. Bezug: GitLab #72, Jira #73, Gitea, Entscheidung 0040.

## Stand

`apps/server/src/tracker-extensions.ts` definiert die Typen und den Type-Guard `trackerExtensions(provider)` außerhalb des SDK (Muster `compareToBase`). `tracker-github-issues` setzt sie um. Andere Tracker-Plugins können sie ohne SDK-Änderung anbieten, aber ohne Typprüfung durch den Compiler.

## Vorschlag

Folgende optionale Methoden in `TrackerProvider`, mit den Typen aus `tracker-extensions.ts` (`TrackerCapabilities`, `CreateIssueInput`, `CreateIssueResult`, `NamedItem`):

```ts
capabilities?(project: string): Promise<{ createIssue: boolean; subIssues: boolean; blockers: boolean; issueTypes: boolean; nativeStatus: boolean }>;
createIssue?(project: string, input: { title: string; body: string; labels?: string[]; milestone?: string; type?: string }): Promise<{ externalId: string; url: string }>;
addSubIssue?(parentExternalId: string, childExternalId: string): Promise<void>;
addBlocker?(externalId: string, blockerExternalId: string): Promise<void>;
listIssueTypes?(project: string): Promise<{ name: string }[]>;
setIssueType?(externalId: string, name: string): Promise<void>;
listNativeStatuses?(project: string): Promise<{ name: string; category?: string }[]>;
setNativeStatus?(externalId: string, nameOrCategory: string): Promise<void>;
getNativeStatus?(externalId: string): Promise<{ name: string; category?: string } | undefined>; // Ticket-Status-Abgleich (`ticket-status-sync.ts`)
```

## Semantik

- `capabilities` meldet je Projekt, was das Plugin kann; fehlt die Methode oder wirft sie, gilt alles als „nicht vorhanden“. Der Server speichert die Antwort 15 Minuten.
- „Nicht vorhanden“ ist kein Fehler: Die nutzende Funktion ist für das Projekt aus, die UI zeigt einen Hinweis. Ein Plugin signalisiert es durch `capabilities` (false), eine leere Liste bei `list…` oder einen Fehler mit `name === "UnsupportedError"`.
- Nur das Fehlen eines Listen-Endpunkts (bei GitHub 404) bedeutet „nicht vorhanden“; ein Fehler beim Schreiben (404/422 auf ein einzelnes Issue) ist ein echter Fehler.
- `milestone` ist Titel oder Nummer; ein unbekannter Wert ist ein Fehler. `type` wird nur gesetzt, wenn das Tracker Typen kennt.
- Name oder Kategorie bei Status: erst Name (ohne Beachtung der Groß-/Kleinschreibung), dann Kategorie.
- Der Server entschärft Titel und Text (Kürzen, `@`, HTML-Kommentare, `/quine`-Zeilen, Marker, Labels `quine:*`) vor dem Aufruf; Plugins müssen das nicht tun.

## Für andere Tracker

- GitLab (#72): Sub-Issues über Work-Item-Hierarchie, Blocker über Issue-Links `blocks`, Typen über Work-Item-Typen; Status ggf. `nativeStatus: false`.
- Jira (#73): Sub-Tasks/Epics, Link-Typ „Blocks“, Vorgangstypen, Workflow-Status.
- Gitea: vermutlich nur `createIssue` und Abhängigkeiten.

## Ergänzung: `getMilestone` (Folge-Tickets für offene Review-Befunde)

Das Folge-Ticket für offene Befunde (`review.followUps`) soll den Meilenstein des Original-Tickets erben. `Task` und `TrackerIssue` kennen ihn nicht. Der Server ruft deshalb die optionale Zusatzmethode `getMilestone(externalId): Promise<string | undefined>` auf (Titel des Meilensteins, `undefined` = keiner oder Ticket unbekannt; nur lesend, ohne Fähigkeit und ohne Audit-Eintrag). Fehlt sie oder wirft sie, entsteht das Folge-Ticket ohne Meilenstein. Vorschlag: ins SDK aufnehmen, entweder als Methode wie oben oder als Feld `milestone?: string` an `TrackerIssue`. Das Plugin `tracker-github-issues` bietet sie bereits an (`issue.milestone.title`).

Ebenso offen: `review-follow-ups.json` (Entwürfe je Aufgabe) ist noch nicht Teil von Export und Import (Entscheidung 0024); ein Import übernimmt keinen Entwurf, und ein nach dem Import erneut gemergtes `done` könnte einen neuen anlegen. Eine eigene Aufgabe sollte das ergänzen, falls Projekte regelmäßig übertragen werden.
