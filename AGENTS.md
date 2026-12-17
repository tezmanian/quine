# Regeln für Coding-Agents

Gilt für jeden Agent, der in diesem Repo arbeitet (Claude Code, Codex, ACP-Agents, Craft Anything).

## Vor dem Arbeiten

- Lies `SPEC.md` und `ARCHITECTURE.md`. Beide sind Inhaltsverzeichnisse; lies die Themendateien unter `docs/spec/` und `docs/architecture/`, die deine Aufgabe betreffen.
- Arbeite nur am Scope der aktuellen Aufgabe. Unklares nicht raten: Frage als Datei in `inbox/` ablegen (`inbox/<datum>-<thema>.md`) und weitermachen, wo es geht.

## Harte Regeln

- `packages/plugin-sdk/src/index.ts` nicht ändern. Wenn ein Interface nicht reicht: Vorschlag in `inbox/` schreiben.
- Keine Secrets, Tokens oder Anmeldedaten in Code, Tests, Logs oder Commits.
- Kein Zugriff auf Dateien außerhalb des Repos.
- Nachträge in `docs/decisions` (bzw. dem Ordner `decisions.path` des Projekts) schreibt der Agent nur auf Anweisung im Prompt.
- Nur der Server schreibt in die Datenbank. Worker und Plugins im Worker benutzen die API.
- Keine neuen Abhängigkeiten ohne kurze Begründung im PR-Text.

## Qualität

- TypeScript strict, keine `any` ohne Kommentar.
- Jede Änderung mit Tests (vitest). `pnpm test` und `pnpm typecheck` müssen grün sein, lokal und in der CI (`.github/workflows/ci.yml`).
- Kleine, in sich geschlossene Commits; ein Baustein pro Pull Request.
- Wenn sich Verhalten ändert: die passende Themendatei unter `docs/spec/` bzw. `docs/architecture/` im selben PR anpassen, also den bestehenden Text umschreiben statt unten anzuhängen. Ein neues Thema (z. B. ein neuer Baustein) bekommt eine neue Datei und eine Zeile unter „Themen“ in `SPEC.md` bzw. `ARCHITECTURE.md`, alphabetisch nach Dateiname. `SPEC.md` und `ARCHITECTURE.md` selbst enthalten keinen Inhalt mehr; `apps/server/test/docs-index.test.ts` prüft die Verzeichnisse.
- Neue Einstellung im Server (`apps/server/src/settings.ts`) ⇒ Texte (Label, Beschreibung, Optionen, neue Abschnitte) in `apps/web/src/messages/<sprache>/settings.json` (de und en) im selben PR; `settings-i18n.test.ts` listet fehlende Schlüssel auf einmal auf.
- Neue Web-Texte gehören in die passende Bereichsdatei unter `apps/web/src/messages/<sprache>/` (z. B. `board.json`, `settings.json`), dieselbe Datei in `de` und `en`. Jeder oberste Schlüssel steht in genau einer Datei; eine neue Bereichsdatei braucht in `index.ts` beider Sprachen genau eine Importzeile und eine Zeile in `AREAS`, beides alphabetisch (`apps/web/test/messages-areas.test.ts` prüft Vollständigkeit und Sortierung). So berühren parallele PRs seltener dieselbe Zeile.
- Sammellisten stehen ein Eintrag je Zeile und alphabetisch, wo die Reihenfolge nichts bedeutet (Importe mit mehreren Namen, `format`-Unions, `AREAS`, `GLOBAL_ACTIONS`). Formatprüfungen von Einstellungen sind ein Eintrag in `FORMAT_VALIDATORS` (`settings.ts`) plus eine Zeile in den `format`-Unions (`settings.ts`, `apps/web/src/lib/types.ts`, `apps/web/src/lib/settings-form.ts`); `apps/server/test/settings-format-mirror.test.ts` gleicht die drei Stellen ab. Erwartete Einstellungs-Schlüssel stehen in `apps/server/test/fixtures/settings/<abschnitt>.txt` (ein Schlüssel je Zeile), nicht inline im Test.
- Prompts, die ins Repo gehen, sind auf Englisch: eingebaute Rollen-Prompts und Prompt-Bausteine im Code, Standard-Prompts und Vorlagen (z. B. Agenten-Standards, Skills der Sammlung) sowie Regeln in `.quine/learnings.md`. Texte für Menschen (Web-UI über die Sprachdateien, Ticket- und PR-Kommentare, Doku, Entscheidungen) bleiben wie bisher.
- In der Sandbox nur die Tests der geänderten Pakete laufen lassen (`pnpm --filter <paket> test`), nicht die ganze Suite; die volle Suite prüft die CI.

## Pull Request

Titel: `<paket>: <was>`. Text: Ziel, Änderungen, Tests, offene Punkte, verwendete Nachweise.
