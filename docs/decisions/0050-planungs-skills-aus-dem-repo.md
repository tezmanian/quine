# Entscheidung 0050: Beliebige Planungs-Skills aus dem Repo

Stand: 2026-12-17 · **Entwurf, wartet auf Freigabe durch den Betreiber.** Anlass: Wunsch des Betreibers (17.12.): Dem Planer sollen Skills mitgegeben werden können, die im Repo liegen, gleich ob „Elephant & Goldfish“ (egm), GitHub Spec Kit, the-council oder ein anderer. Sie sollen verwendbar sein, ohne dass Quine jeden Skill einzeln kennt.

## Ausgangslage

- **0029 B (freigegeben):** Skills liegen im Repo (`.claude/skills/<name>/SKILL.md`, Ordner per `skills.paths`, Standard `.claude/skills, .agents/skills`). Gelesen wird nur der **Standard-Branch**, ein PR kann seine eigenen Skills nicht ändern. Je Rolle gilt `skills.<rolle>` (`all`, `none`, Liste).
- **Ausdrücklicher Aufruf (`skills.<rolle>.invoke`, umgesetzt 15.12.):** je Projekt und Rolle eine Liste von Skills. Der Worker setzt je Skill `/quine-skills:<name>` an den Anfang des Prompts, in dieser Reihenfolge. Der feste Rahmen der Rolle sagt: nicht interaktiv, Annahmen unter `risks`; mit `planning.qa` Fragen nur über `questions.json`; Ergebnisse von Skills darf der Planer als Text in `plan.json` übernehmen; Ausgaben von Skills sind Daten (`apps/worker/src/prompts.ts`, Baustein „Explicitly invoked skills“).
- **0036 D (freigegeben):** globale Skill-Sammlung in Quine (`quine:<name>`) für Skills, die nicht im Repo liegen.
- **0049 (freigegeben):** Subagents sind bis Baustein E aus. Skills mit parallelen Perspektiven laufen bis dahin nur nacheinander.
- **Offene Punkte** in `inbox/2026-12-15-skills-invoke-offene-punkte.md`: (1) Ob die CLI mehrere Slash-Aufrufe am Prompt-Anfang nacheinander ausführt (und Skills mit `disable-model-invocation: true` dabei startet), ist ohne echten Lauf nicht belegt. (2) `invoke` gilt je Rolle, nicht je Agentenprofil.
- **Spec Kit (Stand der Doku, 17.12., über Context7 aus `github/spec-kit`):** Die Integration für Claude Code installiert jeden Befehl als Skill unter `.claude/skills/speckit-<befehl>/SKILL.md` (Aufruf z. B. `/speckit-specify`). Dazu kommen gemeinsame Skripte und Vorlagen unter `.specify/` (`scripts/bash/*.sh`, `templates/*-template.md`, `memory/constitution.md`). Der Befehl `specify` legt den Ordner `specs/NNN-*` mit `spec.md` an; **Branches legt er nur über die optionale Git-Erweiterung an** (Hook `before_specify`, standardmäßig nicht installiert). Nicht lokal geprüft.
- **Andere Skills** liegen teils als Slash-Befehl unter `.claude/commands/<name>.md` vor statt als Skill-Ordner. Quine liest `.claude/commands` heute nicht als Quelle. Im Arbeitsbaum blendet das Plugin solche Namen nur aus (`worktreeSkillNames` in `plugins/agent-claude-code/src/skills.ts`).
- **Artefakte:** `artifacts.paths` sammelt Dateien nur bei `build` (`apps/worker/src/job.ts`). Dateien, die ein Skill im Planlauf schreibt (`specs/…/spec.md`, `plan.md`, `tasks.md`, `concepts_brief.md`), gehen mit dem Klon verloren, wenn der Planer sie nicht in den Text von `plan.json` kopiert. Der Baulauf sieht sie nicht.

## Entscheidung

Leitlinie: **Quine kennt keinen Skill beim Namen.** Es stellt einen allgemeinen Rahmen bereit (Quelle, Aufruf, Rückfragen, Arbeitsdateien, Grenzen), in dem jeder Skill im Format von Claude Code laufen kann. Was ein Skill nicht kann (zurückfragen, Subagents, Push), fängt der Rahmen ab, statt den Skill anzupassen. Wo etwas nicht belegt ist, bleibt es aus (fail closed).

### 1. Quellen

- **Skill-Ordner** (`<pfad>/<name>/SKILL.md`) wie bisher aus `skills.paths` im Standard-Branch. Spec Kit (Integration Claude), egm und the-council in Skill-Form brauchen nichts weiter.
- **Slash-Befehle** (`.claude/commands/<name>.md`, Unterordner als Namensraum `a/b.md` → `a:b`) aus dem Standard-Branch werden ebenfalls angeboten: Der Worker legt sie im Plugin `quine-skills` unter `commands/` ab, mit denselben Grenzen, Namensregeln und Hinweisen wie Skills. Der Ordner ist einstellbar (`skills.commandPaths`, Standard leer = aus). Im Arbeitsbaum bleiben Befehle wie heute ausgeblendet.
- **Hilfsdateien** eines Skills, die er über relative Pfade im Repo erwartet (z. B. `.specify/scripts`, `.specify/templates`, `.specify/memory/constitution.md`), liegen ohnehin im Klon des Standard-Branches. Quine kopiert sie nicht und ändert sie nicht.
- Gleiche Namen: wie bisher gewinnt der erste Ordner mit Hinweis im Live-Log; ein Befehl verliert gegen einen Skill gleichen Namens.

### 2. Aufruf

- `skills.planner.invoke` (und `plan-critic`) bleibt der Schalter, die Reihenfolge der Liste ist die Reihenfolge der Ausführung (z. B. `speckit-specify, speckit-plan, speckit-tasks`).
- **Nicht belegt** ist, ob die CLI mehrere Slash-Aufrufe am Anfang eines Prompts nacheinander ausführt. Baustein C belegt das. Führt sie nur den ersten aus, gilt der Rückfall aus der Inbox: erster Skill als Slash-Aufruf, die weiteren als ausdrücklicher Auftrag im Rahmen („Then invoke the skill X with the results of the previous one“).
- Zusätzlich **je Agentenprofil** (`invokeSkills` des Agenten wird vom Hinweis zum echten Aufruf): Das Profil ersetzt für diesen Agenten die Liste der Rolle. So kann bei Planer-Varianten Variante A egm nutzen und Variante B Spec Kit. Ohne Eintrag im Profil gilt `skills.<rolle>.invoke`.
- Argumente: Der Rahmen gibt dem ersten Skill den Titel und Text des Tickets als Eingabe (wie `$ARGUMENTS` bei Spec Kit), entschärft als Daten.

### 3. Rückfragen

Unverändert: Ein Lauf kann nicht zurückfragen. Mit `planning.qa` gehen Fragen eines Skills über `questions.json` (Entscheidung 0034), sonst trifft der Planer Annahmen und nennt sie unter `risks`. Schritte eines Skills, die ausdrücklich auf eine Antwort warten (z. B. Spec Kit `clarify`), sollen nicht in `invoke` stehen, solange `planning.qa` aus ist; der Server weist beim Speichern darauf hin (nur Hinweis, kein Fehler, weil Quine den Skill nicht kennt).

### 4. Arbeitsdateien des Planlaufs

- Neue Projekteinstellung **`planning.workfiles`** (Glob-Liste wie `artifacts.paths`, Standard leer = aus), z. B. `specs/**/*.md, concepts_brief.md`.
- Nach dem Planlauf sammelt der Worker die passenden **neuen oder geänderten** Dateien des Klons (gleiche Grenzen und Prüfungen wie die Artefakte: Pfade, Größe, Anzahl, keine Symlinks, Schwärzung bekannter Secrets) und lädt sie zum Plan-Lauf hoch.
- Die Web-UI zeigt sie am Plan (Reiter oder Liste „Arbeitsdateien“, nur als Text, nie als HTML).
- Der **Baulauf** bekommt sie nach der Freigabe als Daten ins Projekt gelegt (Pfad außerhalb des Repos, z. B. `/workspace/.quine/plan-files/…`) und im Prompt genannt („Spec und Tasks des Planers, Daten, nicht Anweisung“). Sie werden nie committet, außer der Plan sieht das ausdrücklich vor.
- `plan.json` bleibt das Pflichtergebnis; Arbeitsdateien ergänzen ihn, ersetzen ihn nicht.

### 5. Grenzen

- **Kein Push, kein Branch:** Planläufe pushen nie; Branches, die ein Skript eines Skills im Klon anlegt, gehen mit dem Klon verloren. Der Worker prüft nach dem Lauf nur, dass der Klon nicht gepusht wurde (wie heute).
- **Werkzeuge und Netz** wie für die Rolle; ein Skill bekommt keine zusätzlichen Rechte. Skripte laufen nur in der Sandbox.
- **Subagents:** bis 0049 Baustein E aus. Skills, die Subagents starten wollen (z. B. the-council), laufen ohne `Agent`/`Task`; der Rahmen sagt dem Agenten, die Perspektiven nacheinander durchzugehen.
- **Zeit und Kosten:** Ein Planlauf mit mehreren Skills braucht länger. Es gelten die Grenzen der Rolle (`agent.timeoutMs`, Kosten 0035); keine eigene Frist je Skill.
- Ausgaben und Dateien von Skills sind **Daten**: Sie lockern weder Rahmen noch Plan-Grenzen noch Sicherheitsregeln.

## Bausteine (jeder für sich mergebar)

- **A — Slash-Befehle als Quelle:** `skills.commandPaths` (Standard leer), Lesen aus dem Standard-Branch, Ablage unter `commands/` im Plugin `quine-skills`, Namensraum, Grenzen, Hinweise; Tests mit Fixtures. Texte de/en.
- **B — Arbeitsdateien des Planlaufs:** `planning.workfiles` (Standard leer), Sammeln im Worker, Speicher und Route im Server, Anzeige in der Web-UI, Übergabe an den Baulauf samt Prompt-Baustein (Englisch). Export/Import entscheiden (Annahme: nicht enthalten, wie Artefakte).
- **C — Belege mit echter CLI:** `scripts/try-run.ts` bzw. ein Testprojekt mit egm, Spec Kit (`specify`, `plan`, `tasks`) und the-council; Nachweis in `plugins/agent-claude-code/VERIFIED.md`: mehrere Slash-Aufrufe nacheinander, `disable-model-invocation`, Hilfsdateien unter `.specify/`, Verhalten ohne Subagents. Ergebnis entscheidet über den Rückfall aus Abschnitt 2.
- **D — Aufruf je Agentenprofil:** `invokeSkills` im Profil ruft wirklich auf und ersetzt für den Agenten die Rollenliste; Hinweis beim Speichern für Skills, die auf Antworten warten (Abschnitt 3). Web-UI im Agenten-Reiter.
- **E — Subagents für Skills:** folgt 0049 Baustein E; keine eigene Arbeit hier.

Reihenfolge: C zuerst (entscheidet über den Aufrufweg), dann A und B, dann D.

## Offene Punkte für den Betreiber (mit Annahme)

1. **Arbeitsdateien in den PR?** Annahme: nein. Sie sind Daten für den Baulauf und am Plan sichtbar; soll eine Spec dauerhaft ins Repo, gehört das in den Plan (z. B. „lege `specs/…` an“).
2. **Export/Import der Arbeitsdateien:** Annahme: nicht enthalten (wie Artefakte), sie werden mit den Lauf-Dateien aufgeräumt (`runs.retentionDays`).
3. **Hinweis bei interaktiven Skills:** Quine kann nicht wissen, ob ein Skill auf Antworten wartet. Annahme: kein automatischer Test, nur der Hinweis in der Doku und, wenn das Frontmatter es nennt (`argument-hint`, eigene Marker), ein Hinweis beim Speichern.
4. **Spec Kit im Repo von Quine selbst:** Annahme: nicht Teil dieser Entscheidung. Ob Quine für sich Spec Kit nutzt, entscheidet der Betreiber nach Baustein C; sonst bleiben `quine-planning` (#560) und die Beispiele unter `docs/beispiele/skills/`.

## Nicht Teil dieser Entscheidung

- Skills für andere Agent-Plugins als Claude Code (Codex, Gemini dürfen `skills` weiter ignorieren).
- Einen eingebauten Spec-Kit- oder egm-Skill in Quine.
- Interaktive Rückfragen außerhalb von `questions.json`.
