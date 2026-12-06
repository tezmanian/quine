# Entscheidung 0008: Claude Code im Headless-Betrieb (Runde 5)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Grundlage: `claude --help` von Claude Code **2.1.330** (installierte Version des Betreibers). Diese Datei ist die Freigabe für die genannte Änderung an `packages/plugin-sdk`.

## 1. Streaming aus der Sandbox (SDK-Änderung)

`Workspace.exec` liefert die Ausgabe erst am Ende. Ein Agent-Lauf muss seine Ereignisse aber fortlaufend melden (Live-Log, Herzschlag, Limit-Erkennung). Neu im SDK: `Workspace.spawn(cmd, { env?, stdin?, timeoutMs? })` mit `SpawnedProcess` (`lines`, `stderr()`, `wait()`, `kill()`). `plugins/sandbox-docker` setzt das über `docker exec -i` um; `env` wird per `--env` nur an diesen Prozess gegeben und nie geloggt.

## 2. Anmeldung mit dem Abo: langlebiges Token statt Anmeldeordner

Beantwortet Punkt 5 aus Entscheidung 0007.

- Der Betreiber erzeugt einmal auf seinem Rechner mit `claude setup-token` ein langlebiges Token für sein Abo und legt es als Secret `CLAUDE_CODE_OAUTH_TOKEN` in `QUINE_DATA_DIR/.env` des Workers ab.
- Das Plugin gibt es über `spawn(..., { env: { CLAUDE_CODE_OAUTH_TOKEN } })` nur an den `claude`-Prozess. In der Sandbox zeigt `CLAUDE_CONFIG_DIR` auf ein frisches Verzeichnis auf tmpfs. Der Anmeldeordner des Hosts (`~/.claude`) wird **nicht** eingehängt.
- Folge: Keine Token-Erneuerung im Container kann die Anmeldung auf dem Host entwerten, und keine Sitzungsdaten des Hosts landen in der Sandbox.
- Restrisiko: Der Agent kann das Token in seiner Umgebung lesen. Hinaus kommt er nur zu den Hosts der Allowlist. Die Allowlist bleibt deshalb knapp (Anthropic-API plus nötige Paket-Registries).
- `--bare` wird **nicht** benutzt: In diesem Modus liest Claude Code nur `ANTHROPIC_API_KEY`, kein Abo-Token.
- `detect()` prüft nur `claude --version` und ob das Secret gesetzt ist; es liest den Wert nicht aus und gibt ihn nie zurück.

## 3. Freigaben in Phase 1: die Sandbox ist die Grenze

Ein Freigabe-Werkzeug (`--permission-prompt-tool`) bräuchte einen MCP-Server in der Sandbox mit Rückkanal zum Server. Das kommt in Phase 2. In Phase 1 gilt:

- `--permission-prompts none`: Was nachfragen würde, wird automatisch abgelehnt.
- `--allowedTools` erlaubt die Werkzeuge, die ein Lauf braucht (Lesen, Bearbeiten, Schreiben, Suchen, Bash). Die genaue Liste legt das Plugin fest und dokumentiert sie im README; die Sicherheitsgrenze ist die Sandbox (kein Netz außer Allowlist, kein Zugriff auf den Host, nur eigener Klon).
- Abgelehnte Werkzeugaufrufe meldet das Plugin als `approval_request` mit `risk` (zur Information im Live-Log), nicht als Fehler.
- Die menschlichen Tore bleiben Plan-Freigabe und Merge.

## 4. Aufruf

```
claude -p --output-format stream-json --verbose \
  --session-id <runId> --no-session-persistence \
  --mcp-config <json> --strict-mcp-config \
  --setting-sources project \
  --permission-prompts none --allowedTools <liste> \
  [--model <model>] [--effort <low|medium|high>]
```

Der Prompt kommt über stdin. `--verbose` ist nur nötig, falls `stream-json` es mit `-p` verlangt; das Plugin prüft das beim echten Lauf und hält es im README fest.

## 5. Image-Versionen

Beantwortet Punkt 8 aus Entscheidung 0007: `CLAUDE_CODE_VERSION` im Dockerfile wird auf `2.1.330` festgelegt, `CODEX_VERSION` auf die zum Zeitpunkt aktuelle Version, `node:22-bookworm-slim` auf einen Digest. Aktualisiert wird bewusst per PR.
