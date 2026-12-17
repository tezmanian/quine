# Subagents, Baustein D: offene Frage und Annahme

**Frage:** Kennt die Skill-Sammlung (`refs/quine/skills-collection`, Entscheidung 0036 D) Subagent-Definitionen? Heute enthält sie nur Skills (`<name>/…`).

**Annahme (umgesetzt in `plugins/agent-claude-code/src/subagents.ts`):** Die Sammlung trägt Definitionen im Teilbaum `agents/<name>.md`. Fehlt er, passiert nichts. Bei gleichem Namen gilt die Sammlung (wie bei Skills). Der Worker legt diesen Teilbaum noch nicht an; bis er es tut, kommen Definitionen faktisch nur aus dem Standard-Branch (`.claude/agents/`).

**Weitere Annahmen:**
- Erhalten bleiben nur `name`, `description`, `model` (gegen das Modellmuster aus `args.ts`) und der Prompt-Rumpf; `tools`, `disallowedTools`, `permissionMode`, `mcpServers`, `hooks`, `skills` und Unbekanntes werden gestrichen (fail closed, Hinweis im Live-Log). `--agents` bekommt nie `tools`.
- Die Umgebungsvariablen (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`) setzt Baustein B (#524), nicht dieser Baustein.
- Grenzen: 50 Definitionen, 64 KiB je Datei, 512 KiB insgesamt.
- Nicht belegt: Wirkung von `--agents` mit echter CLI (braucht Token). `capabilities.subagents` bleibt `false`, `Agent`/`Task` bleibt gesperrt (Baustein E).
