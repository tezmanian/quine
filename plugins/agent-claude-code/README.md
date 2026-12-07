# @quine/plugin-agent-claude-code

`AgentAdapter` für die offizielle Claude-Code-CLI (Entscheidung 0008). Er startet `claude` **in der Sandbox**
(`Workspace.spawn`, siehe `plugins/sandbox-docker`) im Headless-Betrieb und übersetzt den JSON-Stream der CLI in
`AgentEvent`s. Geprüft gegen **Claude Code 2.1.330**; Stand der Prüfung und offene Punkte: `VERIFIED.md`.

## Aufruf

```
claude -p --output-format stream-json --verbose \
  --session-id <runId> --no-session-persistence \
  --mcp-config <Datei oder JSON> --strict-mcp-config \
  --setting-sources project \
  --permission-prompts none --allowedTools <Liste> \
  [--model <model>] [--effort <low|medium|high>]
```

Der Prompt kommt über **stdin** (nicht auf die Befehlszeile). Alle Flags gibt es in 2.1.330 (mit `claude --help` im Image bestätigt).

| Flag | Warum |
| --- | --- |
| `-p`, `--output-format stream-json` | Headless-Betrieb mit einem JSON-Ereignis je Zeile |
| `--verbose` | **Pflicht** mit `-p` und `stream-json`: ohne meldet die CLI `Error: When using --print, --output-format=stream-json requires --verbose` (so aufgezeichnet) |
| `--session-id <runId>` | Die Lauf-ID ist die Sitzungs-ID (muss eine UUID sein; sonst startet der Lauf nicht) |
| `--no-session-persistence` | Keine Sitzungsdateien auf der Platte; der Lauf ist nicht fortsetzbar |
| `--mcp-config` + `--strict-mcp-config` | Nur die MCP-Server aus `AgentTask.mcpServers`, keine aus Benutzer- oder Projektdateien. Ohne Server steht `{"mcpServers":{}}` inline, sonst eine Datei im Konfigurationsverzeichnis (der Inhalt kann Tokens enthalten und gehört deshalb nicht auf eine Befehlszeile) |
| `--setting-sources project` | Nur die Einstellungen des Projekts im Klon, nicht die des Benutzers im Container |
| `--permission-prompts none` | Was nachfragen würde, wird automatisch abgelehnt (es gibt in Phase 1 niemanden, der antworten könnte) |
| `--allowedTools` | Feste Liste, siehe unten |
| `--model`, `--effort` | Nur wenn die Aufgabe sie angibt (`effort`: `low`, `medium`, `high`) |

**Nie benutzt:** `--bare` (liest nur `ANTHROPIC_API_KEY`, kein Abo-Token), `--dangerously-skip-permissions`,
`--permission-mode`, `--add-dir`, `--settings`, `--resume`.

## Anmeldung

Der Betreiber erzeugt einmal mit `claude setup-token` ein langlebiges Token für sein Abo und legt es als Secret
`CLAUDE_CODE_OAUTH_TOKEN` in `QUINE_DATA_DIR/.env` ab. Das Plugin gibt es über `spawn(…, { env })` **nur diesem
`claude`-Prozess** mit (`--env NAME` am Docker-Client, der Wert steht nie auf einer Befehlszeile und nicht im
Container). Dazu:

- `CLAUDE_CONFIG_DIR` zeigt auf ein **frisches Verzeichnis** `/tmp/quine-claude-XXXXXX` (tmpfs der Sandbox, Modus 700), das nach
  dem Lauf gelöscht wird. Der Anmeldeordner des Hosts (`~/.claude`) wird **nicht** eingehängt. Deshalb kann nichts im Container die Anmeldung auf dem Host
  entwerten.
- `DISABLE_AUTOUPDATER=1` und `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`: In der Sandbox gibt es keine Selbstaktualisierung und keinen unnötigen Verkehr zu Hosts außerhalb der Allowlist.
- Restrisiko: Der Agent kann das Token in seiner Umgebung lesen. Hinaus kommt er nur zu den Hosts der Allowlist; die bleibt deshalb knapp.
- `detect()` meldet `installed: true` mit der Version aus der Konfiguration `imageVersion` (Standard `2.1.330`), wenn das Secret **gesetzt** ist
  (nie ausgeben, nie speichern), unabhängig davon, ob `claude` auf dem Rechner des Workers liegt; `auth` ist `"subscription"`, sonst `"none"`
  (dann `installed: false`). Ob das Image wirklich diese Version enthält, prüft der Worker beim Start.

## Freigaben: `--allowedTools`

```
Read, Glob, Grep, Edit, Write, NotebookEdit, Bash   (+ mcp__<server> für jeden MCP-Server der Aufgabe)
```

Begründung (Entscheidung 0008, Punkt 3): In Phase 1 gibt es kein Freigabe-Werkzeug (`--permission-prompt-tool` bräuchte einen MCP-Server in
der Sandbox mit Rückkanal zum Server; das kommt in Phase 2). Die **Sicherheitsgrenze ist die Sandbox**: kein Netz außer der Allowlist, kein Zugriff auf
den Host, nur der eigene Klon. Die Liste hält den Agenten bei der Arbeit am Code:

- **Lesen und Suchen** (`Read`, `Glob`, `Grep`), **Ändern** (`Edit`, `Write`, `NotebookEdit`) und **`Bash`** für Tests, Build und Git: alles im Container.
- **Nicht freigegeben, also abgelehnt:** `WebFetch`, `WebSearch` (das Netz ist ohnehin gesperrt), `Task` (Unteragenten), `Skill`, `Workflow`, Cron- und Worktree-Werkzeuge
  und alles Weitere. Jeder abgelehnte Aufruf erscheint als `approval_request` im Live-Log, ist aber kein Fehler.
- Werkzeuge der MCP-Server der Aufgabe (`mcp__<name>`) sind freigegeben, weil sie der Server selbst bereitstellt.
- In 2.1.330 melden `system/init` keine eigenen Werkzeuge `Glob`/`Grep`; die Namen in der Liste schaden nicht (sie sind nur Regeln). Gesucht wird dann über `Bash`.

Die menschlichen Tore bleiben Plan-Freigabe und Merge.

## Netz (`permissions.network`)

Nur **`api.anthropic.com`**. Bestätigt: Mit diesem einen Host erreicht die CLI die API (ein Probelauf mit ungültigem Token
bekam die echte 401-Antwort der API durch den Egress-Proxy). Ob ein **echter** Lauf mit gültigem Token mehr braucht (z. B. `console.anthropic.com`/`platform.claude.com`
für die Token-Prüfung, `statsig.anthropic.com` oder `sentry.io` für Telemetrie), ist **nicht geprüft**; Telemetrie ist über
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` abgeschaltet. Jede Ergänzung gehört hier mit Begründung hinein und in `quine-plugin.json`.
Hosts für Paket-Registries oder Git kommen aus der Aufgabe (`networkAllow` des Workers), nicht aus diesem Plugin.

## Stream-Ereignisse → `AgentEvent`

Die CLI gibt je Zeile ein JSON-Objekt aus. Aufgezeichnet (2.1.330, `test/fixtures/real-*.jsonl`) sind `system/init`, `system/api_retry`,
`assistant` (auch als synthetische Fehlernachricht) und `result`. Alles Übrige ist nach dem dokumentierten Format nachgebaut (`test/fixtures/README.md`).

| Ereignis der CLI | `AgentEvent` |
| --- | --- |
| `system/init` | keins (Version und Modell merkt sich der Adapter fürs Log) |
| `system/api_retry` | `message` „API-Fehler 401 (authentication_failed), neuer Versuch 2/10“ |
| `assistant`, Block `text` | `message` (nur Text, höchstens 4000 Zeichen; `thinking` erscheint nicht) |
| `assistant`, Block `tool_use` | `tool_call { name, input }` (Eingabe unverändert) |
| `user`, `tool_result` ohne Fehler eines Werkzeugs `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | `file_change { path }` (relativ zum Klon, wenn er darin liegt) |
| `user`, `tool_result` mit `is_error`, das die Ablehnung nennt („requested permissions to use …“) | `approval_request { action, risk }` |
| `result.permission_denials[]` (verbindlich), soweit nicht schon gemeldet | `approval_request` |
| `result.usage` | `usage { tokens }` mit Eingabe- plus Ausgabe-Tokens (ohne Cache) |
| Limit (siehe unten) | `usage { limitHit: true, resetsAt? }` |
| `result` | `done { ok: !is_error, summary }` (`result`-Text, höchstens 2000 Zeichen) |
| synthetische `assistant`-Nachricht mit `error` | kein eigenes Ereignis; der Text wird die Zusammenfassung von `done` |

Wichtig: Bei Fehlern steht im `result` trotzdem `subtype: "success"`; entscheidend ist `is_error` (so aufgezeichnet). `risk` ist `low` für Lesen und Ändern von Dateien im Klon,
sonst `high` (Befehle, Netz, MCP, Unbekanntes). `action` nennt nur Werkzeug und Befehl, Pfad oder **Host einer URL** (nie deren Parameter).
Zeilen, die kein JSON sind, erscheinen als `message`; unbekannte Ereignisse werden ignoriert. Es gibt **genau ein** `done` je Lauf, auch bei Abbruch (`ok: false`, „Lauf abgebrochen“),
Zeitlimit (Exitcode 124, „Zeitlimit erreicht“) oder Absturz der CLI (Exitcode und letzte stderr-Zeilen). Das Token wird in jedem Text geschwärzt.

## Limits

Erkannt werden (alle nur nach Dokumentation, **kein echtes Limit aufgezeichnet**, siehe `VERIFIED.md`): `assistant.error === "rate_limit"`, ein `rate_limit_event`
mit Status `rejected`/`blocked`/`exceeded`, `result` mit HTTP-Status 429 und Text wie „usage limit reached“, „5-hour limit reached“, „You've hit your limit“.
`resetsAt` gibt es nur, wenn es eindeutig im Stream steht (Unix-Zeit, z. B. „…limit reached|1796569200“, oder ein ISO-Datum). Eine Uhrzeit wie „resets 3pm“ ist ohne Zeitzone mehrdeutig und wird **nicht geraten**;
der Server nimmt dann seine Wartezeit `QUINE_LIMIT_FALLBACK_MS`.

## Abbruch und Zeitlimit

`cancel(runId)` beendet den Prozess über `kill()` (SIGTERM, nach 5 s SIGKILL; Kindprozesse laufen bis zum `destroy` der Sandbox weiter). Der laufende `run` meldet danach `done { ok: false }`.
Ein Verbraucher, der die Schleife früher verlässt, beendet den Prozess ebenfalls. Harte Obergrenze der Dauer eines Laufs: Konfiguration `timeoutMs` (Standard 4 Stunden). Das übliche Zeitlimit (`agent.timeoutMs`, Standard 2 Stunden) stellt der Betreiber in der Web-UI ein; der Worker erzwingt es selbst und bricht früher ab (Entscheidung 0019).

## Prüfen

- `pnpm --filter @quine/plugin-agent-claude-code test`: Übersetzung (echte und nachgebaute Streams), Aufruf, Adapter mit gefälschter Sandbox. Mit laufendem Docker zusätzlich `test/e2e-docker.test.ts`: der Adapter gegen die echte Sandbox mit einem Ersatz-`claude` (Skript).
- **Echter Lauf** durch den Betreiber: `pnpm -r build && pnpm --filter @quine/plugin-agent-claude-code try-run` (siehe `scripts/try-run.ts` und `VERIFIED.md`).
