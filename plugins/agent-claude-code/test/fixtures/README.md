# Fixtures: Streams von `claude -p --output-format stream-json --verbose`

Jede `.jsonl`-Datei ist die stdout-Ausgabe eines Laufs, eine JSON-Zeile je Ereignis.

| Datei | Herkunft |
| --- | --- |
| `real-not-logged-in.jsonl` | **Aufgezeichnet** mit Claude Code 2.1.330 (Image `quine-sandbox:latest`) am 2026-12-06, ohne Token. Exitcode 1. |
| `real-invalid-token.jsonl` | **Aufgezeichnet** am 2026-12-06 mit einem ungültigen Token (`sk-ant-oat01-UNGUELTIG-…`, absichtlich falsch). Zeigt `system/api_retry` und den 401-Fehler. Exitcode 1. |
| `real-init-with-worktree-agent.jsonl`, `real-init-worktree-hidden.jsonl` | **Aufgezeichnet** mit Claude Code 2.1.330 am 2026-12-16, ohne Token, jeweils nur die erste Zeile (`system/init`) von `claude -p --output-format stream-json --verbose --setting-sources project` in einem Repo mit `.claude/agents/pr-agent.md`: einmal mit der Definition im Arbeitsbaum (`pr-agent` steht in `agents`), einmal nach dem Ausblenden (steht nicht darin). Beleg für Entscheidung 0049, Baustein A. |
| alle übrigen | **Nachgebaut** nach dem dokumentierten Format des Streams (Felder wie in den echten Aufnahmen, Inhalte erfunden). Sie sind **keine** Aufnahmen. Sobald der Betreiber einen echten Lauf gemacht hat (`scripts/try-run.ts`, siehe `VERIFIED.md`), sollen sie durch echte Aufnahmen ersetzt werden. |

Die echten Aufnahmen enthalten nur Testdaten (zufällige UUIDs, kein gültiges Token). Die Dateien `*.stderr` sind die zugehörigen Fehlerausgaben (leer).

Was die echten Aufnahmen belegen (2.1.330):

- `--verbose` ist mit `-p` und `stream-json` **Pflicht** (ohne: `Error: When using --print, --output-format=stream-json requires --verbose`).
- Fehler stehen als synthetische `assistant`-Nachricht (`model: "<synthetic>"`, `error: "authentication_failed"`, `is_api_error_message: true`) und als `result` mit `is_error: true`. Das `subtype` ist dabei trotzdem `"success"`; entscheidend ist `is_error`.
- `system/init` nennt `claude_code_version`, `model`, `tools`, `mcp_servers`, `apiKeySource`.

**`subagent-result.jsonl`** ist **nachgebaut** (Entscheidung 0049, Baustein C), keine Aufnahme: ein `Agent`-Aufruf, eine Nachricht mit `parent_tool_use_id` und ein `result` mit `modelUsage` je Modell. Alle Zahlen sind synthetisch. Es belegt nur die Übersetzung, nicht, ob die echte CLI Subagents in `total_cost_usd`/`modelUsage` einschließt (offen, `VERIFIED.md`).
