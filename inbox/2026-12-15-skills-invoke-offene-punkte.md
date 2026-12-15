# Skills ausdrücklich aufrufen (`skills.<rolle>.invoke`): offene Punkte

Stand: Umsetzung des Tickets „Skills einer Rolle ausdrücklich aufrufen“. Subagents (`Task`, `agent.subagents`) sind **nicht** Teil dieser Umsetzung (Ticket #501, Entwurf 0049); `BASE_ALLOWED_TOOLS` ist unverändert.

## 1. Mehrere Slash-Aufrufe am Prompt-Anfang

Der Worker setzt je Skill eine Zeile `/quine-skills:<name>` an den Anfang des Prompts (stdin von `claude -p`). Das Plugin reicht den Prompt unverändert durch (Test in `plugins/agent-claude-code/test/adapter.test.ts`). Nicht belegt, weil ohne echten Modelllauf: ob die CLI mehrere Slash-Aufrufe untereinander zuverlässig nacheinander ausführt und ob `disable-model-invocation: true`-Skills dabei starten (wie 0029 B, Punkt 3).
**Frage/Vorschlag:** Mit echter CLI und Abo ausprobieren. Falls nur der erste Slash-Aufruf zählt: erster Skill als Slash, weitere als Satz „Then invoke …“.

## 2. Gilt für alle Agenten der Rolle

`skills.<rolle>.invoke` ist projektweit je Rolle (planner, plan-critic, implementer, reviewer), nicht je Agentenprofil und nicht für `answerer`/`ci-fixer`. Verlagerung ins Agentenprofil wäre eine eigene Entscheidung.

## 3. Interaktive Skills

Skills, die mehrere Runden Rückfragen brauchen oder Subagents starten (z. B. `egm-brainstorm`), laufen ohne Rückfrage und ohne `Task`; bis #501 entfällt der Teil mit parallelen Prüfungen.
