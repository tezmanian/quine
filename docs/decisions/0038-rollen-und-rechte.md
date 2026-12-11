# Entscheidung 0038: Rollen und Rechte je Projekt

Stand: 2026-12-11 · freigegeben durch den Betreiber (11.12., 10:48). Anlass: Gespräch am 11.12. Für die Benutzerverwaltung braucht es Rollen und Rechte, die zu den neuen Bereichen passen: Agenten (0036), MCP-Server und Geheimnisse (0037), Skill-Sammlung, Kosten (0035). Ersetzt die Rollentabelle von 0017 und löst #63 (Rechte je Projekt) und #77 (Rolle bei Freigabe per Label).

## Ausgangslage

- Es gibt drei globale Rollen, `viewer`, `member` und `admin` (0017). `apps/server/src/roles.ts` ordnet jeder Route eine Mindestrolle zu.
- Pläne freigeben und mergen darf jedes Mitglied. Konfigurieren darf nur ein Admin.
- Freigaben im Ticket prüfen nur die Listen `approvers`/`requesters`, nicht die Rolle des Benutzers.
- API-Tokens haben eine Höchstrolle (0032).

## Entscheidung

### 1. Vier feste Rollen

| Rolle | Darf |
|---|---|
| **Betrachter** (`viewer`) | alles im Projekt ansehen: Board, Aufgaben, Pläne, Läufe, Logs, Kosten, Einstellungen (ohne Geheimnisse) |
| **Mitglied** (`member`) | + Aufgaben anlegen, Rückfragen beantworten (Web), pausieren/fortsetzen, abbrechen, wiederholen, archivieren, Änderungen anfordern |
| **Maintainer** (`maintainer`, neu) | + Pläne freigeben/ablehnen, **mergen**, Abhängigkeiten ignorieren, Projekt konfigurieren: Einstellungen, Agenten (0036), MCP-Server und Geheimnisse des Projekts (0037), `skills.paths`, Projektrollen vergeben (bis Maintainer) |
| **Admin** (`admin`) | + Benutzer verwalten, Projekte anlegen/löschen, Agenten-Standards, Skill-Sammlung, globale Vorlagen und Geheimnisse, Plugins, Worker, Export/Import, jede Rolle vergeben |

Eigene Rollen gibt es vorerst nicht. Die Tabelle in Abschnitt 3 ist aber so gebaut, dass sie später ohne Codeänderung dazukommen können.

### 2. Rolle je Projekt

- **Globale Rolle:** Jeder Benutzer hat eine. Sie gilt als Standard für alle Projekte.
- **Projektrolle:** Eine Rolle je Benutzer und Projekt überschreibt die globale, nach oben oder unten. Ein Admin ist überall Admin.
- **Kein Zugang:** Die Projektrolle `none` heißt kein Zugang. Das Projekt erscheint dann nicht in Board, Listen, Archiv, Suche, Ereignissen (SSE) und MCP.
- **Verwaltung:** Projekt › Einstellungen › Mitglieder. Ein Maintainer vergibt Rollen bis Maintainer, ein Admin alle.
- **Speicher:** in der Datenbank (nur der Server schreibt), mit Verlauf (wer, wann, was) wie bei Einstellungen.

### 3. Rechte statt Rollen im Code

Jede Route und jede Aktion prüft ein **Recht**, nicht mehr eine Rolle. Beispiele: `task.create`, `task.answer`, `plan.approve`, `pr.merge`, `project.configure`, `agents.configure`, `secrets.write`, `members.manage`, `users.manage`, `skills.manage`, `standards.manage`.

- **Zwei Tabellen in `roles.ts`:** Recht → Mindestrolle, und Route → Recht. `roles.test.ts` scheitert weiter an jeder Route ohne Zuordnung.
- **Rechte je Projekt** gelten mit der Projektrolle, globale Rechte (`users.manage` …) mit der globalen Rolle.
- **API:** `GET /api/me` liefert die wirksamen Rechte je Projekt. Die Web-UI blendet danach aus (`useCan`) und vertraut nicht darauf: Geprüft wird immer im Server.

### 4. Ticket-Logins und Benutzer

- **Zuordnung:** Ein Ticket-Login gehört zu einem Benutzer, wenn dieser eine Identität mit demselben Provider und Login hat (ohne Beachtung der Groß-/Kleinschreibung).
- **Mit Benutzer:** Freigaben und Aufträge im Ticket brauchen dasselbe Recht wie in der Web-UI:
  - `plan.approve` für `quine:freigeben`/`quine:ablehnen`;
  - `task.create` für das Label `quine`;
  - `task.answer` für Antworten auf Rückfragen.

  Gesperrte Benutzer dürfen nichts. `approval.by` wird die Benutzer-ID.
- **Ohne Benutzer:** Es gelten weiter `approvers`/`requesters`. Sie bleiben der Rückfall für Logins ohne Konto.
- **Abweisung:** wie bisher mit einem Kommentar, einmal je Ereignis.

### 5. API-Tokens und MCP

Ein Token wirkt mit den Rechten seines Benutzers, je Projekt, höchstens bis zu der Rolle, die beim Anlegen gewählt wurde. `maintainer` ist dabei wählbar. MCP (0032) prüft dieselben Rechte.

### 6. Übernahme

- `admin` bleibt `admin`, `viewer` bleibt `viewer`.
- `member` bleibt `member`. Weil Mitglieder heute Pläne freigeben und mergen dürfen, gibt es eine einmalige Übernahme: Alle bisherigen `member` werden global zu `maintainer`, sodass niemand ein Recht verliert. Ein Hinweis in der Web-UI bittet den Admin, das zu prüfen.
- Projektrollen gibt es anfangs keine.

## Bausteine

- **A, Server:**
  - Rechte-Tabelle, Rolle `maintainer`, Projektrollen mit Verlauf.
  - Sichtbarkeit (Listen, SSE, MCP), `GET /api/me` mit Rechten, Übernahme.
  - Tokens bis `maintainer`.
- **B, Web-UI:** Mitglieder je Projekt, Rollenauswahl mit `maintainer`, `useCan` auf Rechte umstellen, Hinweis zur Übernahme. Texte in `messages/<sprache>/members.json`.
- **C, Ticket-Logins:** Zuordnung zu Benutzern und Rechte-Prüfung bei Labels und Antworten (#77).

Die Reihenfolge ist A, dann B und C. #63 und #77 gehen in diesen Bausteinen auf.

## Nicht Teil dieser Entscheidung

- Eigene Rollen und Rechte-Sets in der Web-UI.
- Rechte auf einzelne Aufgaben.
- Anmeldung über OIDC: #62, unabhängig.
