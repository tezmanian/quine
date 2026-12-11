# Entscheidung 0039: Projekte mit mehreren Repos

Stand: 2026-12-11 · Vorschlag, wartet auf Freigabe durch den Betreiber. Anlass: Gespräch am 11.12. Ein Projekt kann aus mehreren Repos bestehen, z. B. Frontend und Backend getrennt, dazu eine gemeinsame Bibliothek. Ein Ticket soll alle betroffenen Repos zusammen ändern können.

## Ausgangslage

- Im SDK hat `Project` genau ein `repoUrl`, `Task` genau einen `pullRequest`.
- `ScmProvider` arbeitet je Aufruf mit einem `repoUrl`. Es kann also schon mit mehreren Repos umgehen.
- Der Worker klont ein Repo nach `/workspace`. Prüfungen, Vorbereitung, Skills, Lernregeln und Entscheidungen hängen am einen Repo.

## Entscheidung

### 1. Repos eines Projekts

Ein Projekt hat ein **Haupt-Repo** und bis zu 5 **weitere Repos**:

| Feld | Bedeutung |
|---|---|
| `id` | kurze Kennung (`[a-z0-9-]{1,20}`), z. B. `web`, `api`, `shared`; zugleich Ordnername im Arbeitsbereich |
| `repoUrl`, `scmPlugin`, `base` | wie beim Haupt-Repo |
| `description` | wofür das Repo da ist (geht als Daten in den Prompt) |
| `setupCommand`, `checks.command` | je Repo; leer = Wert des Projekts |
| `mergeOrder` | Zahl für die Reihenfolge beim Mergen (z. B. `shared` vor `api` vor `web`) |

- Das Haupt-Repo bleibt `Project.repoUrl`, das SDK bleibt unverändert. Die weiteren Repos stehen beim Server (`<dataDir>/projects/<id>/repos.json`) und gehen über Export und Import mit.
- Tracker, Entscheidungen (`docs/decisions`), `inbox/` und `.quine/learnings.md` gehören zum Haupt-Repo.
- Skills (0036) und `.claude/agents/` werden aus allen Repos gelesen; bei gleichem Namen gewinnt das Haupt-Repo.

### 2. Arbeitsbereich

- Der Worker klont alle Repos nach `/workspace/<id>/`. Das Haupt-Repo liegt unter `/workspace/<id-des-haupt-repos>/`.
- Ein Projekt mit nur einem Repo bleibt wie heute unter `/workspace`, damit sich nichts ändert.
- Der feste Rollenteil des Prompts listet die Repos mit ID, Beschreibung und Pfad (auf Englisch, siehe AGENTS.md).
- Vorbereitung und Prüfungen laufen je Repo in dessen Ordner, und nur für Repos, die der Plan ändert. Ein geändertes Repo, das ein anderes nutzt, prüft die Prüfung gemeinsam, wenn `checks.command` des Projekts gesetzt ist.

### 3. Plan

- **`plan.json`:** Die betroffenen Dateien bekommen den Präfix `<repo-id>:` (z. B. `web:src/app.tsx`). Jeder Schritt nennt seine Repos.
- **Plan-Kommentar:** Er zeigt die Repos als Abschnitte.
- **Prüfer:** Sie prüfen auch, ob die Änderung über die Repos stimmig ist: Schnittstellen, Versionen, Reihenfolge.

### 4. PR-Gruppe

- **PRs:** Gebaut wird in jedem geänderten Repo ein eigener Branch `quine/<task>` mit eigenem PR. Die PRs einer Aufgabe bilden eine **PR-Gruppe**. Der Server speichert sie in `pr-groups.json`; `Task.pullRequest` zeigt auf den PR im Haupt-Repo bzw. im ersten geänderten Repo.
- **Verlinkung:** Jeder PR verlinkt im Text die anderen PRs der Gruppe (Marker), und das Ticket nennt alle.
- **CI, CI-Reparatur, Konfliktlöser:** Sie arbeiten je PR. Die Aufgabe ist erst „grün“, wenn alle PRs der Gruppe grün sind.
- **Review:** Der Reviewer sieht alle Diffs der Gruppe zusammen und schreibt je PR einen Kommentar (Befunde nach Repo). Ein wichtiger Befund in einem PR hält die ganze Gruppe auf.
- **Merge:**
  - Die Gruppe wird nach `mergeOrder` gemergt. `merge.auto` und der Merge-Knopf verlangen alle PRs grün und geprüft.
  - Scheitert ein Merge mitten in der Gruppe, stoppt Quine, kommentiert in allen PRs und setzt die Aufgabe auf „braucht dich“. Ein automatisches Zurückrollen gibt es nicht.
- **Veraltet (0029/#258):** Die Prüfung läuft je PR.

### 5. Abhängigkeiten und Web-UI

- **Abhängigkeiten:** „blocked by“ bleibt beim Ticket. Eine Abhängigkeit gilt als erfüllt, wenn die ganze Gruppe gemergt ist.
- **Projektseite:** Abschnitt „Repos“ mit Haupt-Repo, weiteren Repos, Reihenfolge und einem Verbindungstest.
- **Aufgabenseite:** PR-Gruppe mit Status je PR (CI, Review, Merge).

## Bausteine

- **A, Repos und Arbeitsbereich:** `repos.json`, Klonen aller Repos, Prompt-Teil, Vorbereitung und Prüfungen je Repo, Plan mit Repo-Präfix, Skills aus allen Repos.
- **B, PR-Gruppe:** Branch und PR je geändertem Repo, Verlinkung, CI, Reparatur und Konflikte je PR, gemeinsames Review, Merge nach Reihenfolge, Stopp bei Fehler.
- **C, Web-UI:** Abschnitt „Repos“, PR-Gruppe auf der Aufgabenseite und im Board (Anzahl PRs, gemeinsamer Status).

Reihenfolge: A, dann B, dann C. A setzt #268 (0036 A) voraus, weil der Prompt-Aufbau dort neu entsteht.

## Nicht Teil dieser Entscheidung

- Mehrere Tracker je Projekt (Issues aus dem Frontend-Repo usw.).
- Monorepo-Teilprojekte: Dafür reicht ein Repo mit `checks.command` je Paket.
- Atomares Mergen über Repos hinweg: GitHub kann das nicht. Wo das nötig ist, löst man es mit Reihenfolge und rückwärtskompatiblen Änderungen.
