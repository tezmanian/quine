# VERIFIED: Codex-CLI 0.174.0

Geprüft am 2026-12-12 in der Sandbox-Umgebung des Entwicklers (codex-cli 0.174.0, Node-Paket `@openai/codex`). **Ohne Zugang zu chatgpt.com/api.openai.com und ohne Abo.** Ein echter Lauf mit Abo steht aus (siehe unten).

## Belegt (Aufnahme oder Ausführung)

- `codex --version` → `codex-cli 0.174.0`.
- `codex exec --help`: `--json` (JSONL auf stdout), `-m/--model`, `-c key=value` (TOML-Wert), `-s/--sandbox`, `--dangerously-bypass-approvals-and-sandbox`, `-C/--cd`, `--skip-git-repo-check`, `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--output-last-message`; Prompt als Argument oder über stdin (`-`).
- `codex login --help`: `status`, `--with-api-key`, `--with-access-token` (stdin), `--device-auth`.
- `codex login status` ohne Anmeldung: „Not logged in“, Exitcode 0.
- `codex login --with-access-token` mit einem beliebigen Text: Fehler „failed to decode agent identity JWT“, Exitcode 1, keine `auth.json`. **Das ist also kein Abo-Token**; der Abo-Weg ist `auth.json` aus `codex login`.
- Lauf ohne Anmeldung und ohne Netz (`test/fixtures/real-no-network.jsonl`): die CLI gibt `thread.started`, `turn.started`, mehrere `error` („Reconnecting… n/5 …“), `item.completed` mit `item.type: "error"` aus und **wiederholt die Verbindung endlos** (Exitcode 124 nur durch `timeout`). Folgerung: ein Zeitlimit des Adapters ist zwingend (`timeoutMs`); ein fehlender Login zeigt sich nicht als schneller Abbruch. Auf stderr kommt u. a. „This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests“.
- Die Binärdatei enthält die Ereignis- und Elementnamen `turn.completed`, `turn.failed`, `item.started/updated/completed`, `agent_message`, `command_execution`, `file_change`, `mcp_tool_call`, `cached_input_tokens`, `reasoning_output_tokens`, die MCP-Schlüssel `http_headers`, `bearer_token_env_var`, `enabled_tools`, `model_reasoning_effort`, die Umgebungsvariable `CODEX_ACCESS_TOKEN` und den Text „You've hit your usage limit …“ (`usage_limit_reached`). Das belegt die Namen, nicht ihre Form im Stream.

## Nur nach Dokumentation/Quelle oder Annahme (nicht aufgezeichnet)

- Form der Elemente: `agent_message.text`; `command_execution.command/aggregated_output/exit_code/status`; `file_change.changes[].path/kind`; `mcp_tool_call.server/tool/arguments/status`; `turn.completed.usage.{input_tokens,cached_input_tokens,output_tokens}` (Annahme: `input_tokens` enthält die Cache-Treffer, `output_tokens` die Denk-Tokens; der Übersetzer rechnet Eingabe + Ausgabe). Alle Fixtures außer `real-no-network.jsonl` sind **nachgebaut**.
- `turn.failed.error.message` bei Anmeldefehlern, Exitcode eines fehlgeschlagenen Laufs.
- Limit: Wortlaut nur aus den Zeichenketten der Binärdatei; `resetsAt` wird nicht gelesen (Zeitformat unbekannt).
- MCP über `config.toml` (`[mcp_servers.<name>]`, `url`, `http_headers`, `env`, `enabled_tools`): Schlüssel in der Binärdatei vorhanden, Verhalten nicht ausgeführt. `mcpHttp: true` beruht darauf.
- `model_reasoning_effort` akzeptiert `low`/`medium`/`high` (die CLI kennt möglicherweise weitere Stufen).
- Modellnamen: das Muster ist nur eine Formprüfung; welche Modelle ein Abo erlaubt, steht nirgends belegt.
- Netz: `chatgpt.com` (Pfad `backend-api/codex` in der Binärdatei) und `api.openai.com` sind freigegeben. Ob die Token-Erneuerung `auth.openai.com` braucht, ist **nicht belegt**; nicht freigegeben.

## Token-Rotation und parallele Läufe (nicht belegt)

Die Anmeldung ist eine **Kopie** von `auth.json` je Lauf (nicht beschreibbar eingehängt, kein Rückschreiben). Erneuert die CLI im Lauf das Token und rotiert dabei das Refresh-Token serverseitig, kann das Original im Secret danach ungültig sein; mehrere parallele Läufe teilen dasselbe Original. Ob und wann das passiert, ist ohne echten Lauf unbekannt. Gegenmaßnahme heute: kein Rückschreiben, Hinweis an den Betreiber (README, `inbox/2026-12-12-codex-abo-nutzungsbedingungen.md`), bei „Token expired“ neu anmelden und das Secret ersetzen.

## Vom Betreiber nachzuholen (echter Lauf)

1. `codex login` auf dem eigenen Rechner, `auth.json` als `CODEX_AUTH_JSON` ablegen.
2. `pnpm -r build && pnpm --filter @quine/plugin-agent-codex try-run --report bericht.md` (Docker, Internet).
3. Ergebnis hier eintragen: echter Stream (als Fixtures aufnehmen und die nachgebauten ersetzen), Form von `file_change`/`command_execution`/`turn.completed`, Limit-Wortlaut, ob die Token-Erneuerung `auth.openai.com` braucht und ob die Anmeldung auf dem Host nach dem Lauf weiter gilt (von Hand `codex` starten); zwei parallele Läufe.
