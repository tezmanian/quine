# Subagents Baustein A (Entscheidung 0049): offene Punkte

- **Gemessen** (CLI 2.1.330, ohne Token): Mit ausgeblendetem `.claude/agents/` fehlt `pr-agent` in `system/init.agents` (`plugins/agent-claude-code/VERIFIED.md`).
- **Nicht geprüft:** Ob `--disallowedTools "Agent(<name>)"` bzw. `Task(<name>)` den *Aufruf* einer Definition ablehnt. Das braucht einen echten Lauf mit Token (ein Aufruf des Subagents im Prompt). Bitte mit Token nachholen und in `VERIFIED.md` eintragen; bis dahin bleibt `capabilities.subagents = false` (ohnehin bis A–C belegt sind).
- **Abweichung vom Plan:** Der Nachweis über `init.agents` steht als vitest-Test mit echter CLI (`test/init-agents.test.ts`, `skipIf` ohne CLI 2.1.330), nicht als Erweiterung von `scripts/try-run.ts` (das Skript braucht Docker und Token, der Nachweis nicht).
- **Abweichung vom Plan:** Das Zurücklegen im Plugin nimmt das Original aus dem Konfigurationsverzeichnis (erhält ausgeschlossene Kopien aus weiteren Repos, Entscheidung 0039); erst wenn es fehlt, kommt der Pfad aus `HEAD`. Der Worker setzt gelöschte Definitionen zusätzlich aus `HEAD` zurück (nur Bau-Läufe).
