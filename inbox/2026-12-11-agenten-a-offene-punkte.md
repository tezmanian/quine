# Agenten je Projekt (0036, Baustein A): offene Punkte

Stand dieses PR: Modell, Speicher, Vererbung, Übernahme, API, Export/Import, `capabilities`, `skills.paths` (Einstellung und Worker-Ermittlung). Folgendes ist **nicht** umgesetzt und sollte als Folge-PR(s) kommen (der PR ist ohnehin groß; so vom Betreiber vorgesehen).

## Folge-PR 1: Parallele Rollen und Ausweichen (Schritte 8–9)
- Prüfer/Reviewer als getrennte Jobs je Agent (Scheduler, `plan-review.ts`, `review-agent.ts`; Zusammenführen der Befunde, „wichtig“ bei einem genügt). Offen: Wie bildet `plan-review.ts` die Nummer der Prüfer (heute 1…n aus `planning.critics`) auf Agenten-IDs ab, ohne laufende Runden zu verfälschen? Vorschlag: Zustand je Runde speichert die Agenten-ID; die Migration nutzt `plan-critic-<n>`.
- Ausweichen (Developer, CI-Reparatur, Konfliktlöser, Lernlauf): Zähler im Task-/Run-Zustand, Ende der Liste = heutiges Fehlerverhalten.
- `roleForPhase` kennt weiter nur vier Rollen; für `ci-fixer`, `conflict-resolver`, `learner`, `answerer` fehlt die Zuordnung Phase → Rolle (CI-Reparatur und Konfliktlösung laufen in Phase `build`; der Job muss die Art mitgeben).

## Folge-PR 2: Claim und Prompt (Schritte 10–11, 14) — umgesetzt in der Nachbesserung; offen bleibt: Agentenbeschreibung ohne `subagents`/`plugin`-Auswertung im Worker, Zusatz-Prompt mit Token-Muster bleibt in `prompts.*`
- `agentOptions` im Claim wird zur Agentenbeschreibung (id, Name, Rolle, Plugin, Fokus, „einer von n“, Zusatz-Prompt, skills, invokeSkills, skillsPaths, Hash). Heute reicht der Server nur Modell/Aufwand durch; Prompts und Skills kommen weiter aus `prompts.*`/`skills.*` des Workers, **nicht** aus den Agenten. Folge: Änderungen des Zusatz-Prompts oder der Skills am Agenten wirken noch nicht auf Läufe; nur Modell und Aufwand.
- Dreiteiliger Prompt (Rollenteil → Projektwissen → Zusatz-Prompt, Englisch) und `invokeSkills`-Zeile (#240) in `apps/worker/src/prompts.ts`.
- `run-agent.json`: Agent-ID, Rolle, Projekt, Hash (Version 2, Version 1 bleibt lesbar), Ausgabe in `/api/runs`, Web-Typen, Live-Log-Zeile.
- Übernahme: Ein alter Prompt mit Token-Muster passt nicht ins Agentenschema und bleibt in `prompts.*` (Warnung im Log); der Worker liest `prompts.*` ohnehin weiter.
- Beim 1-Prüfer-Fall ergibt die Übernahme den Schwerpunkt „allgemein 1“; beim Verdrahten darf das die Ausgabe des Prüfers nicht ändern (heute: Schwerpunkt aus `plan-critic-<name>.md`).

## SDK-Vorschlag: mehrere Skill-Ordner (Schritt 12)
`AgentTask.skills` hat nur `mode` und `names`; das Plugin `agent-claude-code` liest fest `.claude/skills` (`SKILLS_DIR`). Damit stellt es Skills aus `.agents/skills` (zweiter Standardordner von `skills.paths`) nicht bereit. Der Worker ermittelt die Skills aus allen Ordnern (erster gewinnt) und **meldet** Skills aus nicht unterstützten Ordnern im Live-Log, übergibt sie aber nicht. Vorschlag für `packages/plugin-sdk/src/index.ts` (nicht geändert): `AgentTask.skills.dirs?: string[]` (Name → Ordner) oder `sources?: Record<string, string>`; das Plugin legt dann je Skill aus dem richtigen Ordner ab (Claude Code erwartet `.claude/skills`). Ebenso fehlt ein Feld für Agent-Metadaten/Subagent-Schalter (Baustein E).

## Weitere offene Fragen
- „Abgleich je Projekt“ ist umgesetzt (Worker meldet die Namen, Server gleicht ab; `skillsCheck`/`skillSources` in `GET /api/projects/:id/agents`). Er zeigt den Stand des zuletzt gelaufenen Jobs, nicht live; die Anzeige ist Sache von Baustein B.
- Rechte: Agenten je Projekt sind `admin`; mit #287 `agents.configure` (Maintainer) umstellen (`roles.ts`, Aktion `configureAgents`).
- Die alten Einstellungsseiten für `agent.*` bleiben bestehen (Fallback bei leerem Agentenfeld). Baustein B sollte sie ausblenden, sonst gibt es zwei Stellen für Modell/Aufwand.
- Server-Prüfung `skills`-Format der Agenten nutzt die alte Regel (`all`/`none`/Liste); Baustein B/D kann daraus eine echte Namensliste machen.
