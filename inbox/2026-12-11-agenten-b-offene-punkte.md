# Agenten in der Web-UI (0036, Baustein B): offene Punkte

Der Entwurf „Quine – Agentenprofile“ liegt nicht im Repo. Das Layout folgt dem Entscheidungstext und den vorhandenen Bausteinen (Tabs, Card, Formulare). Abweichungen vom Entwurf bitte beim Review nennen.

## Kosten je Agent (Server, Baustein A / 0035)
`GET /api/projects/:id/usage` liefert keine Aufschlüsselung nach Agent. Die Web-UI kennt `AgentView.usage?: { costUsd?, tokens?, runs? }` und zeigt den Kostenblock nur, wenn der Server das Feld liefert; sonst bleibt er weg (kein Raten). Vorschlag: In `GET /api/projects/:id/agents` je Agent `usage` ergänzen (aus `run-agent.json`, Agent-ID und Hash je Lauf), zusätzlich die Auswertung je Projekt, Rolle und Agent.

## Skill-Quelle `repo:`/`quine:`
Entscheidung 0036 §3 nennt die Präfixe `repo:<name>` und `quine:<name>`. `validateSkillList` im Server lässt sie nicht zu (`:` ist kein gültiges Zeichen eines Skill-Namens). Die Web-UI zeigt die Quelle, soweit bestimmbar (im Repo gefunden = „Repo“, sonst „Quelle offen“), und versteht die Präfixe schon, bietet sie aber nicht an. Mit Baustein D (Sammlung) muss der Server die Präfixe annehmen und `skillsCheck` sie auflösen (`missing` nennt heute den rohen Eintrag).

## Rechte
Die Oberfläche richtet sich nach der UI-Aktion `configureAgents` aus `GET /api/me` (heute `admin`). Mit #287/#63 genügt es, die Rolle im Server (`roles.ts`) umzustellen; in der Web-UI ist nichts zu ändern. Der Reiter „Agenten“ ist für alle sichtbar, die das Projekt sehen; ohne das Recht sind die Felder gesperrt.

## Gleichzeitige Änderungen (erledigt)
Umgesetzt: `GET` liefert `version`/`ETag`, `PUT` prüft `If-Match` bzw. `version` im Body (409 `agents_changed`), die Web-UI schickt die Version mit. Siehe SPEC „Agenten je Projekt“.

## Ausgeblendete alte Einstellungen
`agent.model.*`, `agent.effort.*`, `prompts.*` und `skills.<rolle>` sind in den Einstellungsseiten nicht mehr zu sehen (nur Darstellung; Register und Fallback im Server bleiben). Folgen:
- `apps/web/e2e/prompts.spec.ts` (Prompt-Feld und Verlauf in den Projekteinstellungen) entfällt; `settings-resave.spec.ts` nutzt jetzt `planning.alwaysHuman`.
- Der Prompt-Verlauf (`PromptInfo`) und der feste Rahmen je Rolle (`prompts.frame.*`) erscheinen nirgends mehr. Der Rollenteil steht im Agenten-Formular als Kurzbeschreibung; der Verlauf der Agenten-Änderungen (Server: `recordAgentChanges`) hat noch keine Anzeige. Vorschlag: Verlauf je Agent im Bearbeiten-Formular.
- Prompts mit Token-Muster, die nicht in ein Agentenfeld passen, bleiben in `prompts.*` und sind jetzt nur noch über die API änderbar.

## Weiteres
- Die Seite „Agenten-Standards“ fragt die Agenten jedes Projekts ab, um die Zahl der erbenden Projekte zu nennen (ein Aufruf je Projekt). Bei vielen Projekten wäre ein Feld `inheritingProjects` in `GET /api/agent-defaults` besser.
- Modell-/Aufwand-Muster aus `capabilities.models` prüft die Oberfläche nicht vorab; der Server ignoriert ein unbekanntes Modell beim Speichern und meldet es in `ignored`.
