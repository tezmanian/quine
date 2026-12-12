# Subagents (0036 E): Funktion bleibt aus – offene Punkte

Auflage der Freigabe: Definitionen aus dem PR-Branch dürfen nie geladen werden; lässt sich das nicht belegen, bleibt die Funktion aus.

**Befund (CLI 2.1.330, `plugins/agent-claude-code/VERIFIED.md`):** `--setting-sources project` lädt `.claude/agents/*.md` des Arbeitsbaums (Agent erscheint in `init.agents`). Weder `--disallowedTools`, `--settings` (`permissions.deny`, `disableAllAgents`) noch `--agents` blenden ihn aus. Deshalb: `capabilities.subagents = false`, `Task` bleibt gesperrt, der Server liefert `off`.

**Umgesetzt (ohne Wirkung auf das Plugin):** Felder im claim (Server), Klemmen und Prompt-Satz (Worker), Hash, Live-Log-Zeile, lokale `AgentTask`-Erweiterung, Hinweis im Plugin, Tests.

**Noch zu tun, bevor die Funktion an darf:**
1. Weg finden, die Definitionen des Arbeitsbaums auszuschließen: z. B. `.claude/agents/` im Klon vor dem Lauf entfernen bzw. per `git sparse`/Overlay ausblenden (ändert den Arbeitsbaum, muss der Worker zurücksetzen), `--setting-sources` ohne `project` plus eigene Einstellungen, oder eine neuere CLI-Version. Beleg per Test über `init.agents`.
2. Mit Token prüfen: `PreToolUse`-Hook (Ablehnung ab `max` gleichzeitigen Aufrufen), `parent_tool_use_id` im Stream, Plugin-Ordner `agents/`, Kosten/`modelUsage` inklusive Subagent. Ließe sich die Grenze nicht durchsetzen: Lauf bei Überschreitung abbrechen.
3. Dann: `src/subagents.ts` (Hook, Zähler mit mkdir-Sperre), `src/subagent-defs.ts` (Definitionen aus `refs/quine/default-branch`, Frontmatter `tools`/`permissionMode`/`mcpServers`/`hooks` streichen), `translate.ts` (`id`/`parentId`), `capabilities.subagents = true`. Die Sitzungsansicht (`apps/web/src/lib/agent-session.ts`) rückt mit `parentId` schon ein.
4. Kennt die Sammlung aus Quine Subagent-Definitionen? Nicht geprüft; erst relevant mit Punkt 3.
