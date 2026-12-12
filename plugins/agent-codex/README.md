# @quine/plugin-agent-codex

Agent-Plugin für die **OpenAI-Codex-CLI** (`codex exec --json`) mit **ChatGPT-Abo** statt API-Schlüssel. Zweiter Agent neben Claude Code. Der Agent eines Projekts wird über das Agentenmodell gewählt (Agent mit `plugin: codex`), es gibt keine eigene Einstellung.

`codex` läuft **in der Sandbox** (`ws.spawn`), nie auf dem Rechner des Workers. Die CLI steckt im Sandbox-Image (`ARG CODEX_VERSION`, Standard 0.174.0).

## Anmeldung

- Secret `CODEX_AUTH_JSON`: der Inhalt von `~/.codex/auth.json` nach `codex login` (ChatGPT-Abo), einzeilig in `QUINE_DATA_DIR/.env`.
- Je Lauf legt der Adapter ein frisches `CODEX_HOME` auf tmpfs an (`mktemp -d /tmp/quine-codex-XXXXXX`, Modus 700), schreibt die Anmeldung **als Kopie** per stdin hinein (Datei 600, nie auf der Befehlszeile oder in der Umgebung) und löscht das Verzeichnis nach dem Lauf, auch bei Abbruch und Fehler. Der Anmeldeordner des Hosts wird nie eingehängt.
- **Token-Rotation:** rotiert die CLI das Refresh-Token in der Sandbox, bleibt die Kopie im Secret unverändert und kann dadurch ungültig werden; parallele Läufe mit demselben Secret können sich gegenseitig stören. Das ist nicht belegt (siehe `VERIFIED.md`). Bei „Token expired“ `codex login` neu ausführen und das Secret ersetzen.
- `codex login --with-access-token` ist **nicht** der Abo-Weg: die CLI 0.174.0 verlangt dafür ein „agent identity JWT“.

## Netz

Manifest: `api.openai.com`, `chatgpt.com` (Abo-Läufe sprechen mit `chatgpt.com/backend-api/codex`). Das Erneuern des Access-Tokens braucht vermutlich `auth.openai.com`; das ist nicht belegt und deshalb **nicht** freigegeben. Der Betreiber ergänzt es bei Bedarf über `QUINE_NETWORK_EXTRA` (siehe `VERIFIED.md`).

## Rechte und Isolation

`spawn: [codex]`, Secret `CODEX_AUTH_JSON`, kein Dateizugriff außerhalb. Der Adapter startet `codex exec` mit `--dangerously-bypass-approvals-and-sandbox`: Codex' eigene Sandbox (Landlock/seccomp) läuft im Container nicht zuverlässig, und die Quine-Sandbox ist die Isolation (Container, Egress-Allowlist, nur der eigene Klon). Das ist **nur dort** vertretbar. Weitere Flags: `--ephemeral` (keine Sitzungsdateien), `--ignore-rules`, `--skip-git-repo-check`, `-C <Klon>`; Prompt über stdin (`-`).

## Grenzen

- Keine Skills (`capabilities.skills: false`), keine Subagents (`subagents: false`); der Adapter weist im Live-Log darauf hin.
- MCP: `config.toml` im tmp-CODEX_HOME (`[mcp_servers.<name>]`, stdio und http). Die Werkzeugauswahl `@read` wird nicht unterstützt: der Server wird dann nicht übergeben.
- Keine Freigabeanfragen (`approval_request` kommt nie vor), weil Codex ohne Rückfragen läuft.
- Kosten: Codex meldet keinen Preis; `costUsd` fehlt.
- Das Abo-Limit wird am Wortlaut „hit your usage limit“ erkannt (`usage.limitHit`), `resetsAt` bleibt leer.

## Konfiguration

`imageVersion` (Standard 0.174.0, vom Worker beim Start gegen das Image geprüft), `timeoutMs` (harte Obergrenze, Standard 4 h).
