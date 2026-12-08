# Entscheidung 0020: Reihenfolge und Abhängigkeiten aus dem Ticket

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: Der Scheduler kennt Priorität und `dependsOn` (Entscheidung 0005, Punkt 7: planen sofort, bauen erst, wenn alle Abhängigkeiten `done` sind). Die Ticket-Annahme legt aber jede Aufgabe mit Priorität 1 und ohne Abhängigkeiten an. Ketten wie Anmeldung Teil 2 → 3 → 4 muss man deshalb bisher von Hand steuern: Label erst setzen, wenn der Vorgänger gemergt ist.

Ein Baustein, ein Pull Request.

## SDK-Änderung (hiermit freigegeben)

Optional, also rückwärtskompatibel:

```ts
export interface TrackerBlocker {
  externalId: string;   // wie TrackerIssue.externalId, z. B. "owner/name#31"
  closed: boolean;
}

export interface TrackerProvider {
  // … wie bisher …
  /** Tickets, die dieses Ticket blockieren (bei GitHub: „blocked by“). */
  listBlockers?(externalId: string): Promise<TrackerBlocker[]>;
}
```

**GitHub-Plugin:** `GET /repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by` mit Seitenumbruch und Zeitlimit wie bisher. `externalId` wird aus `repository_url` und `number` gebildet, auch für Issues aus anderen Repos. `closed` ergibt sich aus `state`. Token-Recht „Issues: Read“ reicht. Tests mit msw.

## Abhängigkeiten

1. **Wann:** Bei jedem Durchlauf der Ticket-Annahme für jede Aufgabe aus dem Tracker, die noch nicht baut, also im Status `new` bis `queued`. Nicht nur für Issues, die `listIssues` mit `since` liefert, weil eine neue Abhängigkeit `updatedAt` nicht sicher verschiebt. Das ist ein Aufruf je wartender Aufgabe und Durchlauf und für die erwartete Menge in Ordnung.
2. **Abbildung:**
   - Blocker, zu dem es eine Aufgabe aus dem Tracker gibt (gleiche `externalId`, in irgendeinem Projekt): Diese Aufgabe kommt in `dependsOn`. Der Build wartet dann bis zu ihrem `done`, also bis ihr PR gemergt ist.
   - Blocker ohne Quine-Aufgabe: geschlossen gilt als erfüllt. Offen ist ein **externer Blocker**: Der Server merkt ihn sich in `intake.json` (`externalBlockers[taskId]`). Der Scheduler bekommt eine kleine Abfrage `isExternallyBlocked(taskId)` und baut solche Aufgaben nicht. Planen darf Quine wie bei `dependsOn` trotzdem.
   - *Nachtrag (2026-12-08, vom Betreiber freigegeben):* „Planen darf Quine trotzdem“ gilt nur noch, wenn das Projekt `deps.planEarly = on` hat. Sonst wartet auch die Planung: Ein `plan`-Job wird erst vergeben, wenn alle `dependsOn` `done` sind und `isExternallyBlocked` falsch liefert (dieselbe Regel wie für `build`). Grund: Wird der Vorgänger anders umgesetzt als gedacht, passt ein vorab erstellter Plan nicht mehr. Wird eine Abhängigkeit oder ein externer Blocker nach dem Plan erledigt (`planEarly = on` oder nachträglich gesetzt), ersetzt `replan` den Plan, solange der Bau nicht läuft; siehe SPEC.md und ARCHITECTURE.md.
3. **Abgleich:** `dependsOn` wird auf das gesetzt, was das Ticket sagt, auch wenn Abhängigkeiten entfernt wurden. Andere Einträge in `dependsOn`, etwa per API gesetzte, bleiben erhalten; der Server merkt sich, welche aus dem Ticket stammen. Ab `running` ändert sich nichts mehr.
4. **Zyklus:** Ergäbe die neue Liste einen Kreis (A wartet auf B, B auf A), wird sie nicht übernommen. Es kommt ein `server.error` und einmal ein Kommentar im Ticket.
5. **Sichtbarkeit:**
   - Wartet ein Build nur noch auf Abhängigkeiten, kommentiert Quine einmal je Stand: „Wartet auf #31 (noch nicht gemergt), owner/x#5 (offen).“ Der Kommentar trägt die Markierung `waiting`; der Schlüssel in `intake.json` enthält die sortierten Blocker.
   - Das Board zeigt bei blockierten Aufgaben, worauf sie warten. `groupBoard` kennt „Blockiert“ schon; dazu kommen die Nummern bzw. `externalId`s.
6. Fehler des Trackers: `server.error`, die bisherigen Abhängigkeiten bleiben unverändert, der nächste Durchlauf versucht es erneut.

## Priorität

1. Labels **`quine-prio:0`** bis **`quine-prio:3`** (0 = höchste). Ohne Label gilt 1 wie bisher. Sind mehrere gesetzt, gilt die höchste, also die kleinste Zahl.
2. **Nicht** mit dem Präfix `quine:`: `setStatus` des GitHub-Plugins entfernt alle anderen `quine:`-Labels und würde die Priorität bei jedem Statuswechsel löschen.
3. Abgleich bei jedem Durchlauf für Issues aus `listIssues`. Ein Label-Wechsel verschiebt `updatedAt`, das Issue kommt also wieder. Ab `running` ändert sich nichts mehr.

## Tests

- Blocker mit Quine-Aufgabe → `dependsOn`, Build wartet bis `done`, Planen läuft vorher
- geschlossener externer Blocker → erfüllt; offener externer Blocker → kein Build, bis er geschlossen ist
- Blocker entfernt → Abhängigkeit weg; nicht aus dem Ticket stammende Einträge bleiben
- Zyklus → nicht übernommen, ein Kommentar
- ab `running` keine Änderung
- Tracker ohne `listBlockers` → wie bisher
- Prioritäts-Labels inklusive mehrerer und `setStatus` lässt sie stehen
- Warte-Kommentar genau einmal je Stand

## Dokumentation

SPEC.md (Ablauf der Ticket-Annahme), ARCHITECTURE.md (Scheduler, Intake, neue SDK-Methode), README des GitHub-Plugins (Labels `quine-prio:*`, „blocked by“).
