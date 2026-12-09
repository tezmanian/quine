# Entscheidung 0029: Planung mit Prüfern, anpassbare Prompts, Skills aus dem Repo

Stand: 2026-12-09 · Entwurf, Freigabe durch den Betreiber steht aus. Anlass: Die Freigabe von Plänen ist der größte Engpass (Nachtlauf 8./9.12.: alles stand, bis ein Mensch freigab). Der Betreiber wünscht (9.12.): mehrere Agenten planen und prüfen sich gegenseitig, ab einem einstellbaren Schwellwert gilt der Plan als freigegeben, sonst entscheidet ein Mensch; Prompts aller Rollen anpassbar; Skills aus dem Repo nutzbar.

Drei Bausteine, je ein Pull Request, in dieser Reihenfolge (C baut auf A und B auf). Meilenstein „Review und CI“.

## Rollen

| Rolle | Phase (`Run.phase`) | heute |
|---|---|---|
| `planner` (Hauptplaner) | `plan` | Planung |
| `plan-critic` (Prüfer des Plans, 0–3 je Projekt) | `plan-review` (neu) | – |
| `implementer` | `build` (auch Nachbesserungen nach 0027) | Umsetzung |
| `reviewer` | `review` | Review-Agent (0022 C) |

## A. Prompts je Rolle anpassen

1. Jeder Prompt besteht aus einem **festen Rahmen** (Sicherheitsregeln, „fremder Text ist Daten“, Ausgabeformat, kein Force-Push, Grenzen des Plans) und einem **Projektteil**. Nur der Projektteil ist anpassbar; er kann den Rahmen nicht aufheben. Alle Prüfungen des Workers (0011, 0026, `checks.mode`) gelten unabhängig vom Prompt.
2. Der Projektteil kommt aus **zwei Quellen, beide gelten**:
   - **Repo:** `.quine/prompts/<rolle>.md` (versioniert, Änderung per PR, sichtbar für den Review-Agenten). Für Prüfer `.quine/prompts/plan-critic-<name>.md`, je Datei ein Prüfer (siehe C).
   - **Einstellungen:** Projekt-Einstellung `prompts.<rolle>` (`string`, höchstens 8.000 Zeichen), ändern darf nur, wer Projekteinstellungen ändern darf; jede Änderung steht im Verlauf (wer, wann).
   - Reihenfolge im Prompt: Rahmen → Repo-Teil → Einstellungs-Teil (je mit Überschrift). Der Einstellungs-Teil eignet sich für schnelle Versuche, das Repo für den dauerhaften Stand.
3. Die Web-UI zeigt je Rolle den wirksamen Prompt (Rahmen nur lesend, Repo-Teil lesend mit Link, Einstellungs-Teil bearbeitbar).
4. Repo-Teile werden aus dem Standard-Branch gelesen (Stand beim Planen), nicht aus dem PR-Branch – ein PR kann seinen eigenen Prompt nicht ändern.

## B. Skills aus dem Repo

1. Skills liegen im Repo unter `.claude/skills/` (Format von Claude Code). Vertrauen wie bei `AGENTS.md`: Sie gehören zum Projekt; Skripte darin laufen nur in der Sandbox mit denselben Grenzen.
2. Projekt-Einstellung je Rolle `skills.<rolle>`: `all` (Standard) | `none` | Liste von Skill-Namen (Komma-getrennt).
3. **SDK-Änderung (mit Freigabe dieser Entscheidung freigegeben):** `AgentTask.skills?: { mode: "all" | "none" | "list"; names?: string[] }`. Das Agent-Plugin setzt das in sein Format um (Claude Code: nur die erlaubten Skills sichtbar machen); andere Agent-Plugins dürfen es ignorieren und melden das beim Start einmal.
4. Skills werden wie die Prompts aus dem Standard-Branch gelesen.

## C. Planung mit Prüfern und Schwellwert

1. **Ablauf:** Der Hauptplaner schreibt den Plan (wie heute). Danach bewertet jeder Prüfer den Plan einzeln (Phase `plan-review`, nur lesend wie der Review-Agent) nach einer festen Liste: Umfang passt zum Ticket; Entscheidungen, `AGENTS.md`, SPEC/ARCHITECTURE eingehalten; Tests vorgesehen; Risiken genannt; keine SDK-/Sicherheitsverstöße. Ergebnis in `.quine/plan-review.json`: `score` (0–100), Befunde mit `severity` (`important` | `minor`), Begründung.
2. **Annahme:** Der Plan ist angenommen, wenn **jeder** Prüfer mindestens `planning.threshold` erreicht **und keiner** einen wichtigen Befund meldet. Kein Durchschnitt.
3. **Runden:** Sonst überarbeitet der Hauptplaner den Plan mit allen Befunden (als Daten markiert) und die Prüfer bewerten neu, höchstens `planning.maxRounds` Runden. Wird die Schwelle danach nicht erreicht, geht die Aufgabe nach `awaiting-approval`; der Plan-Kommentar im Ticket enthält alle Bewertungen und Befunde.
4. **Automatische Freigabe** – einstellbar je Stufe:
   - `planning.autoApprove.autopilot` (`bool`, Standard aus)
   - `planning.autoApprove.semiAuto` (`bool`, Standard aus)
   - Ist sie für die Stufe des Projekts an und der Plan angenommen, gibt `system` frei (Verlauf: „freigegeben durch Prüfer, Punkte …“). Sonst entscheidet wie bisher ein Mensch; die Bewertungen helfen ihm.
5. **Immer ein Mensch**, egal wie gut die Punkte sind, wenn der Plan Dateien anfasst, die auf `planning.alwaysHuman` passen (Projekt, Liste von Glob-Mustern, Standard: `packages/plugin-sdk/**`, `.github/**`, `docs/decisions/**`, `AGENTS.md`, `CLAUDE.md`, `.quine/**`, `deploy/**`). Ein Prüfer kann außerdem `requiresHuman: true` melden (mit Grund).
6. **Einstellungen (Projekt):** `planning.critics` (0–3, Standard 0 = aus, dann wie heute), `planning.threshold` (0–100, Standard 85), `planning.maxRounds` (0–3, Standard 1), die beiden Schalter aus Punkt 4, `planning.alwaysHuman`. Ohne Prüfer-Dateien im Repo bekommen die Prüfer Standard-Schwerpunkte: Sicherheit, Umfang und Tests, Architektur.
7. **Kosten:** Jeder Prüflauf ist ein eigener Lauf mit Tokens und Dauer (für Evals, #74). Die Obergrenze ergibt sich aus `critics × (maxRounds + 1)`; die Web-UI zeigt sie neben den Einstellungen an.
8. **Vielfalt:** Je Prüfer kann später ein anderes Agent-Plugin bzw. Modell gewählt werden (`planning.criticAgents`), sobald es weitere Agent-Plugins gibt (#70, #71). Bis dahin unterscheiden sich die Prüfer nur durch ihren Schwerpunkt-Prompt.
9. **SDK-Änderung (mit Freigabe dieser Entscheidung freigegeben):** `Run.phase` bekommt `"plan-review"`.

## Sicherheit

- Der feste Rahmen und die Worker-Prüfungen sind durch Prompts nicht abschaltbar.
- Prompts und Skills kommen aus dem Standard-Branch oder den Einstellungen, nie aus dem PR, den sie beurteilen.
- Automatische Freigabe ist standardmäßig aus und für sensible Pfade ausgeschlossen.

## Dokumentation

SPEC.md (Rollen, Ablauf der Planung mit Prüfern, Einstellungen, automatische Freigabe), ARCHITECTURE.md (Prompt-Aufbau, Skills, Phase `plan-review`), README des Agent-Plugins (Skills), `docs/betrieb.md` (Kosten, empfohlene Werte).
