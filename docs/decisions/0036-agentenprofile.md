# Entscheidung 0036: Agentenprofile und Zuordnung zu Rollen

Stand: 2026-12-11 · Vorschlag, wartet auf Freigabe durch den Betreiber. Anlass: Gespräch am 11.12. Der Betreiber möchte Planern, Prüfern und den übrigen Rollen unterschiedliche Modelle, Prompts und Skills zuordnen können, über eine Sammlung von Agentenkonfigurationen. Der Agent soll mitgegeben bekommen, was er ist. UI-Entwurf: Design „Quine – Agentenprofile“ (Seite Agenten, Profil bearbeiten).

## Ausgangslage

- Je Rolle gibt es flache Einstellungen: `agent.model.*`, `agent.effort.*`, `prompts.*` und `skills.*`. Sie gelten nur für `planner`, `implementer` und `reviewer`. `plan-critic` hat Modell und Aufwand (`agent-options.ts`).
- Die Prüfer sind nur eine Anzahl (`planning.critics`). Alle laufen mit derselben Konfiguration.
- Rückfrage-Agent (0034), Lernlauf (0033), CI-Reparatur und Konfliktlöser laufen ohne eigene Konfiguration. Sie bekommen die Werte des `implementer` oder Standardwerte.
- `run-agent.json` merkt je Lauf Modell und Aufwand.

## Entscheidung

### 1. Profile

Ein **Agentenprofil** ist ein benannter Satz von Werten:

| Feld | Bedeutung |
|---|---|
| `id`, `name` | Kennung (`[a-z0-9-]{1,40}`), Anzeigename |
| `kind` | Art der Rolle: `planner`, `plan-critic`, `answerer`, `implementer`, `ci-fixer`, `conflict-resolver`, `reviewer`, `learner` |
| `plugin` | Agent-Plugin, z. B. `claude-code` |
| `model`, `effort` | wie heute (`AGENT_MODEL_PATTERN`, `low`/`medium`/`high`/`max` je nach Plugin) |
| `focus` | nur Prüfer: Schwerpunkt (höchstens 200 Zeichen), z. B. „Sicherheit“ |
| `prompt` | Zusatz-Prompt (höchstens 8000 Zeichen) |
| `skills`, `invokeSkills` | Namen von Skills und ob sie ausdrücklich aufgerufen werden (#240 geht hierin auf); siehe Abschnitt 2 |
| `subagents` | erlaubt ja/nein (Standard nein) |

- **Speicher:** `<dataDir>/agent-profiles.json` (atomar, nur der Server schreibt). Gilt global, Export und Import nehmen die Datei mit.
- **Geheimnisse:** Ein Profil enthält keine Geheimnisse. Prompt und Name werden auf Muster von Tokens geprüft wie andere freie Texte.

### 2. Skills: aus dem Projekt und aus der Sammlung in Quine

Ein Profil nennt Skills nur beim Namen. Ein Lauf bekommt die Skills aus zwei Quellen:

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
- Ein Profil kann die Quelle festlegen: `quine:<name>` nimmt immer den Skill aus der Sammlung, `repo:<name>` immer den aus dem Repo.

**Gemeinsame Regeln:**
- **Bereitstellung:** Das Agent-Plugin legt die Skills des Laufs schreibgeschützt dort ab, wo sein Agent sie erwartet (Claude Code: `.claude/skills`). Skripte darin laufen nur in der Sandbox.
- **Anzeige:** Die Zuordnung und das Profil zeigen je Projekt, welche Skills verfügbar sind und aus welcher Quelle. Fehlende stehen rot da; der Lauf übergeht sie wie heute.
- **Ausdrücklich aufrufen:** `invokeSkills` erzeugt im Rollenteil die Zeile, die verfügbaren Skills zuerst aufzurufen. Fehlende werden dort nicht genannt.

### 3. Zuordnung

- **Je Projekt** (Standard: global) bekommt jede Rolle ein Profil. Die Prüfer bekommen eine **Liste** von Profilen, 0 bis 5. Ihre Länge ersetzt `planning.critics`.
- **Fehlende Zuordnung:**
  - CI-Reparatur und Konfliktlöser nehmen das Profil des Developers.
  - Der Rückfrage-Agent fehlt dann; es antwortet ein Mensch.
  - Planer, Developer und Reviewer sind Pflichtrollen.
- Das Profil muss zur Rolle passen (`kind`). Die Prüfung erfolgt beim Speichern; ein unbekanntes Plugin oder Modell löst einen Hinweis aus.

### 4. Was der Agent mitbekommt

Der Prompt besteht aus drei Teilen in dieser Reihenfolge:

1. **Rollenteil von Quine, fest:** Wer du bist (Rolle, bei Prüfern mit Schwerpunkt), die Ausgabedatei (`plan.json`, `questions.json`, `critique.json`, `review.json` …), die Grenzen der Sandbox, Sicherheitsregeln und dass fremder Text DATEN ist. Das Profil kann diesen Teil weder ersetzen noch abschwächen.
2. **Projektwissen** aus `.quine/learnings.md` für diese Rolle (0033).
3. **Zusatz-Prompt des Profils**, als Ergänzung gekennzeichnet.

Prüfer schreiben ihren Schwerpunkt ins Ergebnis. Plan-Kommentar und Web-UI zeigen dann, welcher Prüfer was gefunden hat.

### 5. Übernahme

Beim ersten Start nach dem Update legt der Server aus den heutigen Einstellungen Standardprofile an, eines je Rolle. `planning.critics = n` ergibt n Zuordnungen auf das Profil „Prüfer“. Danach wird die Zuordnung führend. Die alten Schlüssel bleiben eine Version lang lesbar (nur als Quelle der Übernahme) und werden dann entfernt. Das Verhalten ändert sich durch die Übernahme nicht.

### 6. Fähigkeiten der Plugins

Jedes Agent-Plugin nennt, was es kann: Modelle (Muster), Aufwand ja/nein, Skills ja/nein, Subagents ja/nein. Das steht in `quine-plugin.json` unter `capabilities`, ohne SDK-Änderung. Die Web-UI blendet nicht unterstützte Felder aus, und der Server ignoriert sie mit Hinweis.

### 7. Nachvollziehbarkeit und Kosten

- Je Lauf merkt der Server die Profil-ID und den Stand (Hash) des Profils. `run-agent.json` wird dafür erweitert.
- Laufkarte und Timeline zeigen das Profil. Ein laufender Job behält sein Profil, auch wenn es geändert wird.
- Die Kosten (0035) lassen sich je Profil auswerten. Die Seite „Agenten“ zeigt den API-Preis der letzten 7 Tage je Profil, die Profilseite zusätzlich den Durchschnitt je Lauf und bei Prüfern die übernommenen Befunde.

## Bausteine

- **A, Server:** Profile, Zuordnung, `skills.paths` und Abgleich der Skills je Projekt, Übernahme der heutigen Einstellungen, Prompt-Aufbau (Rollenteil, Projektwissen, Zusatz), alle Rollen (auch Rückfrage-Agent, CI-Reparatur, Konfliktlöser, Lernlauf), Profil je Lauf, API (`/api/agent-profiles`, `/api/projects/:id/agent-roles`), Export/Import.
- **B, Web-UI:** Seite „Agenten“ (Profile, Zuordnung je Projekt) und Profilseite nach dem Entwurf. Texte in `messages/<sprache>/agents.json`.
- **D, Skill-Sammlung in Quine:** Speicher und Stände, Upload und Git-Quelle mit Festlegung auf einen Commit, Prüfung, API für den Worker, Seite „Skills“ in der Web-UI, Vorrang und `quine:`/`repo:` im Profil. Setzt A voraus, unabhängig von B und C.
- **C, mehrere Prüfer mit Schwerpunkt:** parallele Prüfer nach der Liste, Schwerpunkt im Ergebnis, Anzeige im Plan-Kommentar. #240 (Skills ausdrücklich aufrufen) wird in A/C übernommen und geschlossen.

## Nicht Teil dieser Entscheidung

- Profile je Benutzer und Rechte auf Profile (alle Admins dürfen alles).
- Freie neue Rollen. Die Arten sind fest, weil jede eine eigene Ausgabe und einen eigenen Ablauf hat.
