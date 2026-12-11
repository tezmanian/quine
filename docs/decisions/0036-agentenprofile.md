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
| `skills`, `invokeSkills` | Namen von Skills und ob sie ausdrücklich aufgerufen werden (#240 geht hierin auf); siehe „Skills bleiben im Projekt“ |
| `subagents` | erlaubt ja/nein (Standard nein) |

- **Speicher:** `<dataDir>/agent-profiles.json` (atomar, nur der Server schreibt). Gilt global, Export und Import nehmen die Datei mit.
- **Geheimnisse:** Ein Profil enthält keine Geheimnisse. Prompt und Name werden auf Muster von Tokens geprüft wie andere freie Texte.

### 2. Skills bleiben im Projekt

Skills liegen im Repo des Projekts, nicht in Quine. Ein Profil nennt nur Namen. Was ein Lauf bekommt, ist die Schnittmenge aus den Namen des Profils und den Skills im Standard-Branch des Projekts.

- **Ordner:** Neue Projekteinstellung `skills.paths` (Liste, Standard `.claude/skills, .agents/skills`). Der Worker liest in jedem Ordner `<name>/SKILL.md` aus dem Standard-Branch. Arbeitsbaum und PR-Branch zählen nie, wie bisher. Bei gleichem Namen gewinnt der erste Ordner der Liste, mit Hinweis im Live-Log.
- **Bereitstellung:** Das Agent-Plugin legt die Skills dort ab, wo sein Agent sie erwartet (Claude Code: `.claude/skills`), schreibgeschützt. So nutzt auch ein Skill aus `.agents/skills` mit Claude Code.
- **Anzeige:** Die Zuordnung zeigt je Profil und Projekt, welche Skills im Repo vorhanden sind. Fehlt einer, steht er rot mit Hinweis da; der Lauf übergeht ihn wie heute. Die Auswahl im Profil schlägt die Skills der Projekte vor.
- **Ausdrücklich aufrufen:** `invokeSkills` erzeugt im Rollenteil die Zeile, die vorhandenen Skills zuerst aufzurufen. Fehlende werden dort nicht genannt.
- Es gibt keine Skill-Sammlung in Quine selbst. Wer einen Skill in mehreren Projekten will, legt ihn in jedes Repo.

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
- **C, mehrere Prüfer mit Schwerpunkt:** parallele Prüfer nach der Liste, Schwerpunkt im Ergebnis, Anzeige im Plan-Kommentar. #240 (Skills ausdrücklich aufrufen) wird in A/C übernommen und geschlossen.

## Nicht Teil dieser Entscheidung

- Profile je Benutzer und Rechte auf Profile (alle Admins dürfen alles).
- Freie neue Rollen. Die Arten sind fest, weil jede eine eigene Ausgabe und einen eigenen Ablauf hat.
