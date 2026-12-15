# Beispiele: Skills ausdrücklich aufrufen

Zwei kurze, eigene Skills für die Planung. Sie sind nicht-interaktiv geschrieben (keine Rückfragen, Annahmen werden
notiert) und brauchen keine Subagents. Anleitung: `docs/betrieb.md`, Abschnitt „Skills ausdrücklich aufrufen“.

1. Ordner ins Repo kopieren, z. B. `docs/beispiele/skills/plan-spec` → `.claude/skills/plan-spec` (im **Standard-Branch**).
2. Einstellungen des Projekts:
   - `skills.planner` = `plan-spec, plan-brainstorm` (oder `all`)
   - `skills.planner.invoke` = `plan-brainstorm, plan-spec` (Reihenfolge zählt)
3. Der Prompt des Planers beginnt dann mit `/quine-skills:plan-brainstorm` und `/quine-skills:plan-spec`.

`disable-model-invocation: true` im Kopf der Skills verhindert, dass das Modell sie von selbst startet; der
ausdrückliche Aufruf durch den Worker funktioniert trotzdem.
