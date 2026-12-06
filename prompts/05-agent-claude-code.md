Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0007 und 0008). Ändere packages/plugin-sdk nicht (`Workspace.spawn` hat der Betreiber schon ergänzt). Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

## Teil A: `plugins/sandbox-docker`

- `Workspace.spawn` umsetzen: `docker exec -i` im Sandbox-Container, stdout zeilenweise als `lines`, stderr gesammelt (letzte 64 KiB), `wait()` mit Exitcode (124 bei Zeitlimit), `kill()` (SIGTERM, nach 5 s SIGKILL). `env` per `--env` nur an diesen Prozess, nie loggen. `stdin` wird geschrieben und dann geschlossen.
- Dockerfile: `CLAUDE_CODE_VERSION` auf `2.1.330`, `CODEX_VERSION` auf eine feste aktuelle Version, Basis-Image auf einen Digest festlegen (Entscheidung 0008, Punkt 5).
- Tests: Unit-Tests gegen den Fake; Integrationstest mit echtem Docker (Streaming von mehreren Zeilen mit Pausen, Zeitlimit, kill, env nicht in `docker inspect` sichtbar).

## Teil B: `plugins/agent-claude-code`

`AgentAdapter` nach Entscheidung 0008:

- Startet `claude` in der Sandbox über `ws.spawn` mit dem Aufruf aus Entscheidung 0008, Punkt 4. Prompt über stdin, `--session-id` = `runId`.
- Anmeldung: Secret `CLAUDE_CODE_OAUTH_TOKEN` (im Manifest unter `permissions.secrets`) als `env` an den Prozess; `CLAUDE_CONFIG_DIR` auf ein frisches Verzeichnis auf tmpfs. Kein Anmeldeordner des Hosts, kein `--bare`.
- MCP-Server aus `AgentTask.mcpServers` als JSON an `--mcp-config` mit `--strict-mcp-config`.
- Freigaben: `--permission-prompts none` und eine feste `--allowedTools`-Liste (im README begründet). Abgelehnte Werkzeugaufrufe → `approval_request`-Ereignis.
- Übersetzt den Stream in `AgentEvent`s (`message`, `tool_call`, `file_change`, `usage`, `done`). Erkennt Limit-Meldungen als `usage.limitHit` mit `resetsAt`, wenn angegeben.
- `cancel(runId)` beendet den Prozess über `kill()`.
- `detect()`: `claude --version` und ob das Secret gesetzt ist (Wert nie lesen oder ausgeben); `auth: "subscription"`.
- `quine-plugin.json`: `extensionPoint: "agent"`, `spawn: ["claude"]`, `secrets: ["CLAUDE_CODE_OAUTH_TOKEN"]`, `network: ["api.anthropic.com"]` (plus was ein echter Lauf zusätzlich braucht; jede Ergänzung im README begründen).
- README: Aufruf mit allen Flags, Version 2.1.330, `--allowedTools`-Liste, Format der Stream-Ereignisse.

Tests: aufgezeichnete Beispiel-Streams (Fixtures) → erwartete Ereignisse, inklusive Fehler, abgelehntem Werkzeug und Limit; Aufruf-Argumente; `cancel`.

## Teil C: echter Lauf (manuell, durch den Betreiber)

Ein Skript `plugins/agent-claude-code/scripts/try-run.ts`, das mit echtem Docker und echtem Token in einem Test-Repo die Aufgabe „Lege README-test.md mit einem Satz an“ ausführt und die Ereignisse ausgibt. Das Ergebnis (Datum, Version, Dauer, Auffälligkeiten, ob `--verbose` nötig war, ob die Anmeldung auf dem Host danach weiter gilt) kommt in `plugins/agent-claude-code/VERIFIED.md`. Kann der Agent den Lauf nicht selbst ausführen (kein Token, kein Docker), legt er das Skript an und schreibt in `VERIFIED.md`, was der Betreiber tun muss.
