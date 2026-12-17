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
| `--disable-slash-commands` | Nur bei `AgentTask.skills.mode = "none"`: alle Skills und Befehle aus |
| `--plugin-dir <Konfig>/skills-plugin`, `--settings <JSON>` | Nur bei `all`/`list`: die erlaubten Skills aus dem Standard-Branch; die JSON-Einstellung blendet Skills des Arbeitsbaums und mitgelieferte aus (siehe „Skills“) |
| `--model`, `--effort` | Nur wenn die Aufgabe sie angibt (`effort`: `low`, `medium`, `high`) |

**Nie benutzt:** `--bare` (liest nur `ANTHROPIC_API_KEY`, kein Abo-Token), `--dangerously-skip-permissions`,
`--permission-mode`, `--add-dir`, `--resume`. `--settings` nur mit Skills (ohne `AgentTask.skills` wie bisher nicht).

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
- **Nicht freigegeben, also abgelehnt:** `WebFetch`, `WebSearch` (das Netz ist ohnehin gesperrt), `Task` (Unteragenten), `Workflow`, Cron- und Worktree-Werkzeuge
  und alles Weitere. Jeder abgelehnte Aufruf erscheint als `approval_request` im Live-Log, ist aber kein Fehler.
- **`Skill` nur je erlaubtem Skill:** mit `AgentTask.skills` (`all`/`list`) kommt je Skill eine Regel `Skill(quine-skills:<name>)` dazu, nie das bloße `Skill`; bei `none` bleibt das Werkzeug abgelehnt (siehe „Skills“).
- Werkzeuge der MCP-Server der Aufgabe (`mcp__<name>`) sind freigegeben, weil sie der Server selbst bereitstellt.
- In 2.1.330 melden `system/init` keine eigenen Werkzeuge `Glob`/`Grep`; die Namen in der Liste schaden nicht (sie sind nur Regeln). Gesucht wird dann über `Bash`.

Die menschlichen Tore bleiben Plan-Freigabe und Merge.

## Skills (Entscheidung 0029, Baustein B)

`AgentTask.skills` (`{ mode: "all" | "none" | "list"; names? }`) legt fest, welche Skills aus `.claude/skills/` des Repos der Agent sieht. Der Worker bestimmt sie je Rolle aus
den Projekt-Einstellungen `skills.planner|implementer|reviewer` und den Skills im **Standard-Branch**; das SDK trägt nur Namen und Modus.

- **Quelle:** Der Worker setzt vor jedem Lauf die Referenz `refs/quine/default-branch` im Klon auf den Stand des Standard-Branches (der Klon ist im Container gemountet; der Agent
  kann `origin/HEAD` ändern, die Referenz wird vor jedem Lauf neu gesetzt). Das Plugin liest dort mit `git ls-tree` und `git archive` die Skills (nur reguläre Dateien; Symlinks,
  Submodule und Ordner ohne `SKILL.md` fehlen; höchstens 100 Skills, 1000 Dateien, 1 MiB je Datei, 4 MiB je Skill, 16 MiB insgesamt) und legt sie als Claude-Code-Plugin
  `quine-skills` unter `<Konfigurationsverzeichnis>/skills-plugin/` ab (tmpfs, wird nach dem Lauf mit dem Konfigurationsverzeichnis gelöscht). Die Skills heißen dort `quine-skills:<name>`.
  Fehlt die Referenz oder scheitert das Anlegen, gilt `none` mit Hinweis im Live-Log (fail closed).
- **Namen** werden gegen `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` geprüft; ein ungültiger Name in `list` (z. B. `../x`) lässt den Lauf vor dem Start scheitern.
- **Argumente:** `all`/`list` → `--plugin-dir`, `--settings` und je Skill `Skill(quine-skills:<name>)` in `--allowedTools`. `none` → `--disable-slash-commands`, `Skill` bleibt abgelehnt.
  Ohne das Feld (älterer Worker) bleibt alles wie bisher.
- **Ausdrücklicher Aufruf (`skills.<rolle>.invoke`):** Der Worker setzt `/quine-skills:<name>` je Skill als erste Zeilen in `AgentTask.prompt`. Das Plugin ändert den Prompt nicht (er geht unverändert über stdin an `claude -p`; Test in `test/adapter.test.ts`); der Namensraum `quine-skills:` ist derselbe wie bei `Skill(quine-skills:<name>)` in `--allowedTools`. `Task` (Subagents) bleibt in `BASE_ALLOWED_TOOLS` gesperrt. Ob die CLI mehrere Slash-Aufrufe und `disable-model-invocation`-Skills so startet, ist ohne echten Modelllauf nicht belegt (`inbox/2026-12-15-skills-invoke-offene-punkte.md`). Anleitung: `docs/betrieb.md`, Abschnitt 3d.
- **Skills des PR-Branches werden nicht geladen.** Warum diese Methode (mit der echten CLI 2.1.330 geprüft, `test/skills.test.ts`, Init-Meldung `skills`):
  - `--setting-sources project` lädt `.claude/skills` des Arbeitsbaums mit; das Weglassen von `project` würde die Skills ausblenden, schaltet aber auch das Projekt-Gedächtnis
    (`CLAUDE.md`/`AGENTS.md`) ab ("project memory is off") und kam deshalb nicht in Frage.
  - `--disable-slash-commands` schaltet alle Skills ab, auch die erlaubten; es wird nur für `none` benutzt.
  - Gewählt: Einstellung `skillOverrides` (`{"<name>": "off"}`) über `--settings` für jeden Namen unter `.claude/skills/` und `.claude/commands/` des Arbeitsbaums, dazu
    `disableBundledSkills: true` und `off` für die beiden Skills der eingebauten Plugins (`doctor`, `plugin-authoring`). Die erlaubten Skills sind namensräumlich (`quine-skills:…`) und
    kollidieren nicht mit gleichnamigen Skills des PR-Branches. Das Gate ist zusätzlich `--allowedTools`: ohne Regel ist jeder andere Skill bei `--permission-prompts none` abgelehnt.
  - Nicht benutzt: Skills aus dem Arbeitsbaum löschen oder verschieben (das landete im Diff und im Commit).
  - Grenze: Skills, die der Agent selbst während des Laufs anlegt oder in Unterordnern, sind nicht ausgeblendet; die Regeln in `--allowedTools` lassen sie nicht ausführen.
- **Skripte** in Skills laufen wie alles andere nur in der Sandbox mit denselben Grenzen (kein Netz außer der Allowlist).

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
| `result.usage` | `usage { tokens }` mit der Summe aus Eingabe-, Ausgabe-, Cache-Lese- und Cache-Schreib-Tokens |
| Limit (siehe unten) | `usage { limitHit: true, resetsAt? }` |
| `result` | `done { ok: !is_error, summary }` (`result`-Text, höchstens 2000 Zeichen) |
| synthetische `assistant`-Nachricht mit `error` | kein eigenes Ereignis; der Text wird die Zusammenfassung von `done` |

Wichtig: Bei Fehlern steht im `result` trotzdem `subtype: "success"`; entscheidend ist `is_error` (so aufgezeichnet). `risk` ist `low` für Lesen und Ändern von Dateien im Klon,
sonst `high` (Befehle, Netz, MCP, Unbekanntes). `action` nennt nur Werkzeug und Befehl, Pfad oder **Host einer URL** (nie deren Parameter).
Zeilen, die kein JSON sind, erscheinen als `message`; unbekannte Ereignisse werden ignoriert. Es gibt **genau ein** `done` je Lauf, auch bei Abbruch (`ok: false`, „Lauf abgebrochen“),
Zeitlimit (Exitcode 124, „Zeitlimit erreicht“) oder Absturz der CLI (Exitcode und letzte stderr-Zeilen). Das Token wird in jedem Text geschwärzt.

## Fähigkeiten (`capabilities`)

`quine-plugin.json` nennt unter `capabilities`, was das Plugin kann (Entscheidung 0036, Abschnitt 8): `models` (Muster erlaubter Modellnamen, RegExp-Quelltext),
`efforts` (`low`, `medium`, `high`), `skills` (`true`) und `subagents` (`false`: bewusst aus, solange sich Definitionen des Arbeitsbaums nicht ausblenden lassen; siehe „Subagents“ unten und `VERIFIED.md`). Der Server liest die Angabe (`GET /api/plugins`) und
ignoriert beim Speichern eines Agenten Felder, die das Plugin nicht unterstützt, mit Hinweis (`ignored` in der Antwort). Das SDK ändert sich dadurch nicht.
Skills stellt das Plugin weiter nur aus `.claude/skills` bereit; weitere Ordner aus `skills.paths` meldet der Worker im Live-Log und übergibt sie nicht.

## Subagents (Entscheidung 0036 E, 0049 A): bewusst aus

`Task` bleibt gesperrt, `capabilities.subagents` ist `false`. Grund: Mit `--setting-sources project` lädt die CLI 2.1.330 Definitionen aus `.claude/agents/` des **Arbeitsbaums** (PR-Branch); `--disallowedTools`, `--settings` und `--agents` blenden sie nicht aus (`VERIFIED.md`). Solche Definitionen dürfen nie wirken (Rechte, Prompt-Injektion). Der Server liefert deshalb `subagents: "off"`; bekommt das Plugin `AgentTask.subagents` trotzdem (lokale Erweiterung des Workers), ignoriert es das Feld und schreibt einen Hinweis ins Live-Log. **Baustein A (Entscheidung 0049):** Das Plugin blendet `.claude/agents/` des Arbeitsbaums vor dem Lauf aus (`src/agent-defs.ts`: Verschieben in das Konfigurationsverzeichnis, bei Fehler startet der Lauf nicht) und legt es danach zurück, auch bei Abbruch, Zeitlimit und Fehler; Änderungen des Agenten dort werden verworfen und im Live-Log gemeldet. Der Worker setzt zusätzlich `.claude/agents/` vor Commit und Push auf den Startstand des Klons zurück (auch bei vom Agenten dort committeten Änderungen). **Baustein B (Obergrenze und Tiefe):** Mit `AgentTask.subagents` und freigegebenem Mechanismus (`SUBAGENTS_ENABLED = false` in `src/adapter.ts`, bisher aus) setzt das Plugin `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` und `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (höchstens 10 Minuten, nie mehr als die Restzeit), trägt per `--settings` Hooks für `Agent|Task` und `SubagentStart`/`SubagentStop` ein (`src/subagent-guard.ts`: Zähler mit Sperre bis zum Ende des Subagents, Tiefe 1, Ablehnungen im Live-Log, Integritätsprüfung von Skript und Zähler nach dem Lauf) und beendet den Lauf mit `ok=false`, wenn der Stream mehr als `max` gleichzeitige oder verschachtelte Subagents zeigt, die der Hook nicht abgelehnt hat (abgelehnte Aufrufe mit Fehler-`tool_result` sind kein Verstoß). Nicht belegt mit echter CLI (`VERIFIED.md`). Die Funktion bleibt aus, bis die Bausteine A–C gemergt und belegt sind. Offene Punkte: `inbox/2026-12-11-subagents-offen.md`.

## Limits

Erkannt werden (alle nur nach Dokumentation, **kein echtes Limit aufgezeichnet**, siehe `VERIFIED.md`): `assistant.error === "rate_limit"`, ein `rate_limit_event`
mit Status `rejected`/`blocked`/`exceeded`, `result` mit HTTP-Status 429 und Text wie „usage limit reached“, „5-hour limit reached“, „You've hit your limit“.
`resetsAt` gibt es nur, wenn es eindeutig im Stream steht (Unix-Zeit, z. B. „…limit reached|1796569200“, oder ein ISO-Datum). Eine Uhrzeit wie „resets 3pm“ ist ohne Zeitzone mehrdeutig und wird **nicht geraten**;
der Server nimmt dann seine Wartezeit `QUINE_LIMIT_FALLBACK_MS`.

## Abbruch und Zeitlimit

`cancel(runId)` beendet den Prozess über `kill()` (SIGTERM, nach 5 s SIGKILL; Kindprozesse laufen bis zum `destroy` der Sandbox weiter). Der laufende `run` meldet danach `done { ok: false }`.
Ein Verbraucher, der die Schleife früher verlässt, beendet den Prozess ebenfalls. Harte Obergrenze der Dauer eines Laufs: Konfiguration `timeoutMs` (Standard 4 Stunden). Das übliche Zeitlimit (`agent.timeoutMs`, Standard 2 Stunden) stellt der Betreiber in der Web-UI ein; der Worker erzwingt es selbst und bricht früher ab (Entscheidung 0019).

## Prüfen

- `pnpm --filter @quine/plugin-agent-claude-code test`: Übersetzung (echte und nachgebaute Streams), Aufruf, Adapter mit gefälschter Sandbox. Mit laufendem Docker zusätzlich `test/e2e-docker.test.ts`: der Adapter gegen die echte Sandbox mit einem Ersatz-`claude` (Skript). Ist Docker oder das Image nicht lieferbar (z. B. Docker Hub 401/429; Fehlercodes `docker_unavailable`, `image_failed`, `create_failed` beim Warmup), wird dieser Test mit Warnung übersprungen (`test/docker-ready.ts`), andere Fehler bleiben rot.
- **Echter Lauf** durch den Betreiber: `pnpm -r build && pnpm --filter @quine/plugin-agent-claude-code try-run` (siehe `scripts/try-run.ts` und `VERIFIED.md`).

### Baustein D: Definitionen über `--agents`

Nur wenn der Worker `AgentTask.subagents.max` (1–8) setzt, liest `src/subagents.ts` Definitionen aus `refs/quine/default-branch` (`.claude/agents/<name>.md`) und, falls vorhanden, aus dem Teilbaum `agents/` von `refs/quine/skills-collection` (bei gleichem Namen gilt die Sammlung; Annahme, `inbox/2026-12-16-subagents-d-offen.md`). Nie aus dem Arbeitsbaum. Das Frontmatter wird nach einer Allowlist gesäubert: nur `name`, `description`, `model` und der Rumpf bleiben; `tools`, `disallowedTools`, `permissionMode`, `mcpServers`, `hooks`, `skills` und Unbekanntes werden gestrichen (Hinweis im Live-Log, „Subagents: …“). Nicht lesbares Frontmatter, eingebaute Namen, zu große Dateien (64 KiB; das erzeugte JSON höchstens 96 KiB, weitere Definitionen entfallen mit Hinweis), Symlinks und Submodule werden übersprungen; Fehler ⇒ keine Definitionen. Das Ergebnis geht als `--agents <json>` (ohne `tools`) an die CLI. `Agent`/`Task` bleibt gesperrt, `capabilities.subagents` bleibt `false`; die Umgebungsvariablen setzt Baustein B.
