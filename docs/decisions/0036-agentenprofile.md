# Entscheidung 0036: Agenten je Projekt – Rollen, mehrere Agenten, Subagents, Skills

Stand: 2026-12-11 · Vorschlag, wartet auf Freigabe durch den Betreiber. Anlass: Gespräch am 11.12.

Der Betreiber möchte Planern, Prüfern und den übrigen Rollen unterschiedliche Modelle, Prompts und Skills geben.

- **Je Projekt konfigurierbar:** Quine gibt Standards vor, das Projekt konfiguriert um.
- **Mehrere Agenten je Rolle** sind möglich.
- **Subagents:** Ein Agent soll sie starten dürfen, etwa ein Developer bei großen Aufgaben.
- **Skills** kommen aus dem Repo und aus einer Sammlung in Quine.

UI-Entwurf: Design „Quine – Agentenprofile“.

## Ausgangslage

- **Rollen-Einstellungen:** Je Rolle gibt es flache Einstellungen: `agent.model.*`, `agent.effort.*`, `prompts.*` und `skills.*`. Global, je Projekt überschreibbar, aber nur für `planner`, `implementer` und `reviewer`. `plan-critic` hat Modell und Aufwand (`agent-options.ts`).
- **Prüfer:** Sie sind nur eine Anzahl (`planning.critics`) mit derselben Konfiguration.
- **Übrige Rollen:** Rückfrage-Agent (0034), Lernlauf (0033), CI-Reparatur und Konfliktlöser haben keine eigene Konfiguration.
- **Subagents** sind gesperrt. Das Plugin `agent-claude-code` gibt nur `Read`, `Glob`, `Grep`, `Edit`, `Write`, `NotebookEdit`, `Bash` und erlaubte Skills frei (`tools.ts`). `Task` wird bei `--permission-prompts none` abgelehnt.
- **`run-agent.json`** merkt je Lauf Modell und Aufwand.

## Entscheidung

### 1. Zwei Ebenen: Standard und Projekt

- **Standard (global):** Quine bringt je Rolle einen Standard-Agenten mit. Ein Admin kann die Standards ändern (Seite „Standards“). Es gibt keine frei benannten globalen Profile.
- **Projekt:** Jedes Projekt hat einen Reiter **„Agenten“**.
  - Je Rolle steht dort eine **Liste von Agenten**. Neue Projekte starten mit den Standards.
  - Jedes Feld eines Agenten erbt vom Standard der Rolle, bis es im Projekt überschrieben wird. Die Web-UI markiert „angepasst“ und bietet „zurück auf Standard“.
  - Ein späteres Update am Standard kommt im Projekt an, wo nichts überschrieben ist.
- **Wiederverwenden:** „Agent aus Projekt X kopieren“ legt eine unabhängige Kopie an, ohne Verknüpfung.
- **Speicher:** Die Standards liegen in `<dataDir>/agents.json`, die Agenten eines Projekts in `<dataDir>/projects/<id>/agents.json`. Beide schreibt nur der Server atomar. Export und Import nehmen sie mit.

### 2. Agent: Felder

| Feld | Bedeutung |
|---|---|
| `id`, `name` | Kennung (`[a-z0-9-]{1,40}`, je Projekt eindeutig), Anzeigename |
| `role` | `planner`, `plan-critic`, `answerer`, `implementer`, `ci-fixer`, `conflict-resolver`, `reviewer`, `learner` |
| `plugin` | Agent-Plugin, z. B. `claude-code` |
| `model`, `effort` | wie heute (`AGENT_MODEL_PATTERN`; Aufwand je nach Plugin) |
| `focus` | Schwerpunkt (höchstens 200 Zeichen), z. B. „Sicherheit“; Pflicht, wenn eine Rolle mehrere parallele Agenten hat |
| `prompt` | Zusatz-Prompt (höchstens 8000 Zeichen) |
| `skills`, `invokeSkills` | Namen von Skills und ob sie ausdrücklich aufgerufen werden (#240 geht hierin auf); siehe Abschnitt 3 |
| `subagents` | `off` (Standard) / `on`, dazu `maxSubagents` (1–8, Standard 3); siehe Abschnitt 5 |
| `enabled` | an/aus, ohne zu löschen |

Ein Agent enthält keine Geheimnisse. Prompt und Name werden auf Muster von Tokens geprüft wie andere freie Texte.

### 3. Skills: aus dem Repo und aus der Sammlung in Quine

Ein Agent nennt Skills nur beim Namen. Ein Lauf bekommt die Skills aus zwei Quellen:

**a) Projekt-Skills** liegen im Repo des Projekts.
- **Ordner:** Neue Projekteinstellung `skills.paths` (Liste, Standard `.claude/skills, .agents/skills`). Der Worker liest in jedem Ordner `<name>/SKILL.md` aus dem Standard-Branch. Arbeitsbaum und PR-Branch zählen nie, wie bisher.
- Gibt es denselben Namen in zwei Ordnern, gewinnt der erste Ordner der Liste, mit Hinweis im Live-Log.

**b) Skill-Sammlung in Quine**, global für alle Projekte, z. B. `egm-brainstorm` oder `spec-kit`.
- **Hinzufügen** darf nur ein Admin, auf zwei Wegen:
  - als Upload (Zip oder Ordner);
  - aus einem Git-Repo. Dann wird der Skill auf einen Commit festgelegt; ein Update ist eine bewusste Handlung mit Diff-Ansicht.
- **Prüfung beim Hinzufügen:**
  - `SKILL.md` mit Name und Beschreibung muss vorhanden sein;
  - höchstens 5 MB und 200 Dateien;
  - keine Symlinks, keine Pfade außerhalb des Skill-Ordners;
  - Dateien, die wie Zugangsdaten aussehen, werden abgelehnt.

  Die Web-UI zeigt an, ob der Skill Skripte enthält.
- **Speicher:** `<dataDir>/skills/<name>/<stand>/`, nur der Server schreibt. Der Worker holt den Stand über die API und prüft ihn per Hash.
- **Stände:** Jeder Stand bleibt erhalten, bis kein Lauf und kein Profil ihn mehr braucht. Ein Lauf merkt sich Name und Stand.
- **Export/Import** nimmt die Sammlung mit.

**Vorrang:**
- Gibt es einen Namen in beiden Quellen, gilt der Projekt-Skill, mit Hinweis im Live-Log. Das Repo ist spezifischer.
- Ein Agent kann die Quelle festlegen: `quine:<name>` nimmt immer den Skill aus der Sammlung, `repo:<name>` immer den aus dem Repo.

**Gemeinsame Regeln:**
- **Bereitstellung:** Das Agent-Plugin legt die Skills des Laufs schreibgeschützt dort ab, wo sein Agent sie erwartet (Claude Code: `.claude/skills`). Skripte darin laufen nur in der Sandbox.
- **Anzeige:** Der Reiter „Agenten“ des Projekts zeigt, welche Skills verfügbar sind und aus welcher Quelle. Fehlende stehen rot da; der Lauf übergeht sie wie heute.
- **Ausdrücklich aufrufen:** `invokeSkills` erzeugt im Rollenteil die Zeile, die verfügbaren Skills zuerst aufzurufen. Fehlende werden dort nicht genannt.

### 4. Mehrere Agenten je Rolle

Jede Rolle nimmt eine Liste, höchstens 5 aktive Agenten. Was „mehrere“ heißt, hängt an der Rolle:

| Rolle | Mehrere Agenten bedeuten | Standard |
|---|---|---|
| Planer | **Varianten:** Jeder schreibt einen Plan (bzw. Rückfragen). Die Prüfer bewerten alle Varianten, der beste Plan geht zur Freigabe; die übrigen stehen als „Varianten“ im Plan-Kommentar und in der Web-UI. Der Mensch kann eine andere Variante freigeben. Fragt ein Planer zurück, wartet die Runde, und alle bekommen die Antworten. | 1 |
| Prüfer | **Parallel**, je Schwerpunkt; Befunde zusammengeführt und nach Schwerpunkt gekennzeichnet (ersetzt `planning.critics`) | 0–1 |
| Rückfrage-Agent | **Parallel**, Antwort mit der höchsten Sicherheit; bei Widerspruch geht die Frage an einen Menschen | 0 |
| Developer | **Reihenfolge/Ausweichen:** Der erste baut. Bei Limit (`limitHit`), Zeitüberschreitung oder Fehler des Agenten übernimmt der nächste (z. B. anderes Modell oder Plugin). Kein paralleles Bauen am selben Branch; dafür gibt es Subagents. | 1 |
| CI-Reparatur, Konfliktlöser, Lernlauf | **Reihenfolge/Ausweichen** wie Developer; leer = erster Developer | 0 |
| Reviewer | **Parallel**, je Schwerpunkt (z. B. Code und Sicherheit); Befunde zusammengeführt, ein Kommentar im PR. „Wichtig“ bei einem genügt für den Änderungswunsch. | 1 |

- Pflicht sind mindestens ein Planer, ein Developer und ein Reviewer, sobald `review.agent` ≠ `off` ist.
- Parallele Agenten zählen einzeln auf `worker.concurrency`, und der Server vergibt sie wie getrennte Jobs.

### 5. Subagents

- **Erlauben:** Je Agent (`subagents = on`) gibt das Plugin das Werkzeug für Unteragenten frei (Claude Code: `Task`), sonst bleibt es gesperrt wie heute. Plugins ohne Subagents melden das in ihren Fähigkeiten, die Web-UI blendet den Schalter aus.
- **Gleiche Grenzen:** Subagents laufen im selben Container mit derselben Sandbox, denselben Werkzeugen und Skills und demselben Netz. Sie erben die Rechte des Agenten; mehr bekommen sie nie.
- **Grenzen:**
  - `maxSubagents` steht im Rollenteil des Prompts und wird geprüft. Startet der Agent mehr gleichzeitig, lehnt das Plugin ab und meldet das im Live-Log.
  - Die Zeitgrenze des Laufs (`agent.timeoutMs`) gilt für alles zusammen.
  - Kosten und Tokens (0035) enthalten die Subagents.
- **Eigene Definitionen:** Subagent-Definitionen aus `.claude/agents/` werden wie Skills nur aus dem Standard-Branch des Repos und aus der Sammlung in Quine übernommen, nie aus dem PR-Branch.
- **Live-Log:** Er zeigt Aufrufe von Subagents eingerückt unter dem Agenten.
- **Wofür:** Developer bei großen Aufgaben (Teile parallel umsetzen, Tests schreiben lassen), Reviewer bei großen Diffs. Für Planer und Prüfer ist es möglich, aber standardmäßig aus.

### 6. Was der Agent mitbekommt

Der Prompt besteht aus drei Teilen in dieser Reihenfolge:

1. **Rollenteil von Quine, fest:**
   - Wer du bist: Rolle, Name und Schwerpunkt, „einer von n“ bei mehreren.
   - Die Ausgabedatei: `plan.json`, `questions.json`, `critique.json`, `review.json` …
   - Grenzen der Sandbox, Sicherheitsregeln, ob und wie viele Subagents erlaubt sind, und dass fremder Text DATEN ist.

   Ein Agent kann diesen Teil weder ersetzen noch abschwächen.
2. **Projektwissen** aus `.quine/learnings.md` für diese Rolle (0033).
3. **Zusatz-Prompt des Agenten**, als Ergänzung gekennzeichnet.

### 7. Übernahme

Beim ersten Start nach dem Update:

- Die globalen Werte von `agent.*`, `prompts.*`, `skills.*` werden zu den Standards.
- Projektwerte werden zu Überschreibungen im Projekt.
- `planning.critics = n` ergibt n Prüfer mit den Schwerpunkten „allgemein 1…n“.

Das Verhalten ändert sich dadurch nicht. Die alten Schlüssel bleiben eine Version lang lesbar und werden dann entfernt.

### 8. Fähigkeiten der Plugins

Jedes Agent-Plugin nennt in `quine-plugin.json` unter `capabilities`, was es kann: Modelle (Muster), Aufwand, Skills, Subagents. Das braucht keine SDK-Änderung. Die Web-UI blendet nicht unterstützte Felder aus, und der Server ignoriert sie mit Hinweis.

### 9. Nachvollziehbarkeit und Kosten

- Je Lauf merkt der Server Projekt, Rolle, Agent-ID und den Stand (Hash) der wirksamen Konfiguration. `run-agent.json` wird dafür erweitert.
- Ein laufender Job behält seine Konfiguration.
- Laufkarte und Timeline zeigen den Agenten.
- Die Kosten (0035) lassen sich je Projekt, Rolle und Agent auswerten.

## Bausteine

- **A, Server und Worker:**
  - Standards und Agenten je Projekt mit Vererbung je Feld, Übernahme, Prompt-Aufbau.
  - Alle Rollen mit Liste:
    - Prüfer und Reviewer parallel;
    - Developer, CI-Reparatur, Konfliktlöser und Lernlauf mit Ausweichen;
    - Planer vorerst nur einer, die Varianten kommen in C.
  - `skills.paths`, Agent je Lauf, API (`/api/agent-defaults`, `/api/projects/:id/agents`), Export/Import.
- **B, Web-UI:** Reiter „Agenten“ im Projekt (Rollen mit Listen, Agent bearbeiten, Vererbung) und Seite „Standards“, nach dem Entwurf. Texte in `messages/<sprache>/agents.json`.
- **C, mehrere Planer als Varianten:** Bewertung durch die Prüfer, Varianten im Plan-Kommentar und in der Web-UI, Freigabe einer anderen Variante.
- **D, Skill-Sammlung in Quine:** wie Abschnitt 3 b, mit Seite „Skills“.
- **E, Subagents:** Schalter und `maxSubagents`, Freigabe im Plugin, Definitionen aus `.claude/agents/`, eingerückter Live-Log, Kosten inklusive.

Die Reihenfolge ist A, dann B. C, D und E folgen unabhängig voneinander. #240 wird in A übernommen und geschlossen.

## Nicht Teil dieser Entscheidung

- Rechte je Projekt auf die Agenten-Konfiguration: Es gilt Admin, bis #63 (Rechte je Projekt) kommt.
- Freie neue Rollen: Die Rollen sind fest, weil jede eine eigene Ausgabe und einen eigenen Ablauf hat.
- Mehrere Developer parallel am selben Branch: Dafür gibt es Subagents.
