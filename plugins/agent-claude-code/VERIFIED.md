# Verifizierung: plugins/agent-claude-code

Stand: 2026-12-06 (Runde 5). Geprüft gegen **Claude Code 2.1.330** (so im Image `quine-sandbox:latest` installiert).

**Der echte Lauf mit Token ist erfolgreich** (siehe „Ergebnis des echten Laufs“). In der Umgebung, in der der Agent gearbeitet hat, gab es kein `CLAUDE_CODE_OAUTH_TOKEN` (und der Agent hat
sich keines besorgt). Alles, was ohne Token prüfbar war, ist unten festgehalten; der Rest ist die Aufgabe des Betreibers.

## Was der Betreiber tun muss (einmal, ca. 5 Minuten)

1. Docker Desktop starten.
2. Auf dem eigenen Rechner ein langlebiges Token für das Abo erzeugen: `claude setup-token`. Das Token ausgeben lassen und **nicht** in den Chat oder ins Repo kopieren.
3. Als Secret ablegen: Umgebungsvariable `CLAUDE_CODE_OAUTH_TOKEN` setzen **oder** in `QUINE_DATA_DIR/.env` (Standard `./data/.env`, steht in `.gitignore`) eine Zeile `CLAUDE_CODE_OAUTH_TOKEN=<Token>`.
4. Im Repo: `pnpm -r build`, dann `pnpm --filter @quine/plugin-agent-claude-code try-run -- --report try-run-ergebnis.md`.
   Das Skript legt ein Test-Repo und eine Sandbox an (Netz nur zu `api.anthropic.com`), lässt Claude Code „Lege README-test.md mit einem Satz an.“ ausführen, gibt die Ereignisse mit Zeitstempel aus, prüft das Ergebnis im Klon und schreibt den Bericht.
   Optionen: `--model`, `--effort`, `--allow host1,host2` (weitere Hosts, falls die CLI einen braucht), `--timeout-min`, `--keep`.
5. Den Bericht unten unter „Ergebnis des echten Laufs“ einfügen und danach **von Hand prüfen, dass die Anmeldung auf dem Rechner weiter gilt** (`claude` starten und etwas fragen).
6. Auffälligkeiten festhalten, besonders:
   - Blockierte Verbindungen (der Lauf braucht einen weiteren Host als `api.anthropic.com`): im Bericht „API-Wiederholungen“, in `docker logs quine-sbx-<id>-proxy` (mit `--keep`) die `DENY`-Zeilen. Den Host mit Begründung in `quine-plugin.json` und in der README ergänzen.
   - Abgelehnte Werkzeuge (`approval_request`): reichen die Werkzeuge der Liste (`README`, Abschnitt Freigaben)?
   - Ein **echtes Stream-Beispiel** mit Werkzeugaufruf: `--report` allein enthält keinen Rohstream. Zum Aufzeichnen im Skript `--keep` benutzen und im Container selbst `claude -p … > stream.jsonl` laufen lassen, oder in `try-run.ts` kurz die Roh-Zeilen ausgeben; dann `test/fixtures/` ergänzen (die nachgebauten Streams ersetzen).
   - Ein erreichtes **Abo-Limit**: Wortlaut und `resetsAt` als Fixture ablegen (siehe „Nicht belegt“).

## Ergebnis des echten Laufs

Ausgeführt vom Betreiber am 2026-12-06 (Windows 11, Docker Desktop, Token aus `claude setup-token`), Bericht von `try-run`:

- Version in der Sandbox: `claude 2.1.330 (Claude Code)` (Image-Stand laut Dockerfile: 2.1.330)
- Ergebnis: erfolgreich; `done ok=true`: „Ich habe `/workspace/README-test.md` mit dem Satz „Dies ist eine Test-README-Datei.“ angelegt.“
- Dauer: 10,9 s; erstes Ereignis nach 6,8 s
- Ereignisse: `tool_call` ×1, `file_change` ×1, `message` ×1, `usage` ×1, `done` ×1
- `--verbose` nötig: ja
- Netz: nur `api.anthropic.com` in der Allowlist hat gereicht, keine blockierten Verbindungen
- Anmeldung auf dem Host: Anmeldedatei vorher und nachher unverändert (699 Byte, gleiche Änderungszeit). `claude` liegt auf diesem Rechner nicht im Suchpfad des Skripts (ENOENT), daher keine Prüfung über die CLI; von Hand prüfen.
- **Auffälligkeit:** `git status` im Klon meldete `M README.md`, obwohl der Agent nur einen Werkzeugaufruf (Anlegen von `README-test.md`) gemacht hat. Ursache: Der Klon entsteht auf dem Host mit Git für Windows (`core.autocrlf=true`) und bekommt CRLF-Zeilenenden; das Git im Linux-Container sieht die Datei dadurch als geändert. Behoben in `plugins/sandbox-docker` (Klon mit `--config core.autocrlf=false --config core.eol=lf`, Test mit simulierter globaler Windows-Konfiguration). Bei einem erneuten `try-run` muss `git status --short` nur noch `?? README-test.md` zeigen.

Damit belegt: Abo-Anfragen mit dem Token aus `setup-token` funktionieren ohne Anmeldedatei im Container.

## Was ohne Token geprüft ist (2026-12-06)

Alles mit der echten CLI 2.1.330 im Image und echtem Docker (Windows 11, Docker Desktop, Engine 28.0.4):

- **Alle Flags des Aufrufs gibt es** (`claude --help`): `-p`, `--output-format stream-json`, `--verbose`, `--session-id <uuid>` (muss eine UUID sein), `--no-session-persistence`, `--mcp-config`, `--strict-mcp-config`, `--setting-sources`, `--permission-prompts <host|none>`, `--allowedTools`, `--model`, `--effort` (`low`, `medium`, `high`, `xhigh`, `max`).
- **`--verbose` ist nötig:** Ohne meldet die CLI `Error: When using --print, --output-format=stream-json requires --verbose` (aufgezeichnet, auch vom Skript automatisch geprüft).
- **Streams aufgezeichnet:** ohne Token (`real-not-logged-in.jsonl`) und mit ungültigem Token (`real-invalid-token.jsonl`): `system/init` (mit `claude_code_version`, `model`, `tools`), `system/api_retry`, synthetische `assistant`-Nachricht mit `error`, `result` mit `is_error: true` (aber `subtype: "success"`), Exitcode 1. Der Adapter macht daraus je ein `done { ok: false }` mit der Meldung der CLI.
- **Netz:** Mit nur `api.anthropic.com` in der Allowlist erreicht die CLI die API durch den Egress-Proxy (echte 401-Antwort auf das ungültige Test-Token).
- **Verdrahtung gegen die echte Sandbox** (`test/e2e-docker.test.ts`, Ersatz-`claude` als Skript): Ereignisse kommen fortlaufend an; Argumente, stdin und env stimmen im Container; das Token liegt nur in der Umgebung dieses Prozesses (nicht in `docker inspect`, nicht in Argumenten); das Konfigurationsverzeichnis ist frisch, Modus 700, auf tmpfs und danach gelöscht; die MCP-Konfiguration kommt als Datei, nicht auf die Befehlszeile; `cancel` und Zeitlimit beenden den Prozess und liefern `done { ok: false }`. Ist Docker oder das Image nicht lieferbar (`docker_unavailable`, `image_failed`, `create_failed` beim Warmup), wird der Test mit Warnung übersprungen.
- **Trockenlauf von `try-run`** mit absichtlich ungültigem Token: Das Skript läuft komplett durch (Sandbox, `--verbose`-Prüfung, Lauf, Bericht, Aufräumen) und endet mit Exitcode 1; ohne Token mit Exitcode 2 und Anleitung.
- Die Anmeldedatei des Hosts (`~/.claude/.credentials.json`) blieb dabei unverändert (Größe und Zeit, ohne sie zu lesen). Dass sie bei einem echten Lauf unverändert bleibt, ist wegen der gewählten Bauweise (kein Einhängen des Anmeldeordners) zu erwarten, aber erst mit dem echten Lauf belegt.

## Subagents (Entscheidung 0036 E), geprüft 2026-12-11 mit CLI 2.1.330 ohne Token

Aufbau: temporäres Repo mit `.claude/agents/pr-agent.md` (nur im Arbeitsbaum), Aufruf `claude -p --output-format stream-json --verbose --setting-sources project --permission-prompts none`, gelesen wurde `system/init` (`agents`, `tools`); kein API-Aufruf nötig.

- Das Werkzeug heißt in `init.tools` **`Task`**.
- **Ergebnis, das die Funktion blockiert:** Mit `--setting-sources project` steht `pr-agent` (Definition nur im Arbeitsbaum) in `init.agents`. Mit `--setting-sources user` nicht (das würde aber auch alle anderen Projekteinstellungen abschalten).
- Ohne Wirkung auf die Liste blieben: `--disallowedTools "Task(pr-agent)"` und `"Agent(pr-agent)"`, `--settings '{"permissions":{"deny":["Task(pr-agent)"]}}'`, `--settings '{"disableAllAgents":true}'`, `--agents '{"pr-agent":…}'`, `--allowedTools "Task(general-purpose)"`.
- Damit lässt sich „Definitionen des PR-Branches wirken nie“ nicht belegen. Vorgabe der Freigabe: Funktion bleibt aus (`Task` gesperrt, `capabilities.subagents = false`), Punkt in `inbox/`.
- **Nicht geprüft** (braucht einen echten Lauf mit Token): Ablehnung durch einen `PreToolUse`-Hook, `parent_tool_use_id` im Stream, Plugin-Ordner `agents/`, Kosten/`modelUsage` mit Subagent.

## Subagents: Definitionen des Arbeitsbaums ausblenden (Entscheidung 0049, Baustein A), geprüft 2026-12-16 mit CLI 2.1.330 ohne Token

Aufbau: temporäres Repo mit `.claude/agents/pr-agent.md`, `CLAUDE_CONFIG_DIR` auf einen leeren Ordner, Aufruf `claude -p --output-format stream-json --verbose --setting-sources project --permission-prompts none`, gelesen wurde die erste Zeile (`system/init`, Feld `agents`); kein API-Aufruf. Automatisiert in `test/init-agents.test.ts` (läuft nur mit `claude` 2.1.330), aufgezeichnet in `test/fixtures/real-init-*.jsonl`.

- Ohne Ausblenden: `agents` = `claude, Explore, general-purpose, Plan, pr-agent, statusline-setup` (**rot**: `pr-agent` aus dem Arbeitsbaum).
- Nach `hideWorktreeAgents` (Ordner in das Konfigurationsverzeichnis verschoben): `agents` = `claude, Explore, general-purpose, Plan, statusline-setup` (**grün**, `unexpectedAgents` leer). Nach `restoreWorktreeAgents` liegt die Datei wieder da.
- Das Werkzeug heißt in `init.tools` weiterhin `Task` (nicht `Agent`).
- `--disallowedTools "Agent(<name>)"` ändert `init.agents` nicht (wie bereits gemessen); die Liste bleibt gleich.
- **Nicht geprüft** (braucht einen echten Lauf mit Token): ob `Agent(<name>)`/`Task(<name>)` den **Aufruf** ablehnt; Umgebungsvariablen `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, Hintergrund-Wartezeit (Bausteine B/E). Nicht geklärt, ob die CLI Definitionen aus anderen Quellen lädt (`~/.claude/agents` im Konfigurationsverzeichnis ist leer, Elternordner des Klons); in der Messung kamen nur die eingebauten Namen vor.
- Die Funktion bleibt aus (`capabilities.subagents = false`).

## Subagents: Tokens und Kosten (Entscheidung 0049, Baustein C), Stand 2026-12-17

- **Übersetzung:** `usage.tokens` = größere Summe aus `result.usage` und `result.modelUsage` (Eingabe, Ausgabe, Cache; nie addiert), `usage.models` alle Modelle aus `modelUsage`, `costUsd` aus `total_cost_usd`. Test mit dem **nachgebauten** Strom `test/fixtures/subagent-result.jsonl`; er belegt nur die Übersetzung, **nicht** das Verhalten der CLI.
- **Nicht belegt** (braucht einen echten Lauf mit Token und einem Subagent-Aufruf): ob `total_cost_usd`/`modelUsage` der CLI 2.1.330 die Subagents einschließen, ob `parent_tool_use_id` im Strom steht und ob das Werkzeug `Agent` oder `Task` heißt. Offen, siehe `inbox/2026-12-16-subagents-c-offen.md`.
- Die Funktion bleibt aus (`capabilities.subagents = false`).

## Nicht belegt (nur nach Dokumentation oder Annahme)

- Ein **authentifizierter** Lauf: Form von `assistant` mit `tool_use`, `user` mit `tool_result`, `result` bei Erfolg. Die Fixtures dafür (`success-write-file`, `permission-denied`, `tool-error-and-edit`, …) sind **nachgebaut** (`test/fixtures/README.md`).
- Wie genau die CLI ein erreichtes **Abo-Limit** meldet (Wortlaut, `error`-Feld, ob und wie `resetsAt` angegeben wird, ob ein `rate_limit_event` kommt). Erkannt werden mehrere bekannte Formen (siehe README, „Limits“); ob eine davon die echte ist, zeigt erst ein echtes Limit.
- Wie die CLI eine mit `--permission-prompts none` automatisch abgelehnte Werkzeugnutzung im Stream meldet. Das Plugin verlässt sich auf `result.permission_denials` (dokumentiert) und erkennt zusätzlich den Text im `tool_result`.
- Unter Windows ist `claude` auf diesem Rechner nicht im Suchpfad; `detect()` meldet hier `installed: false`. Läufe sind davon nicht abhängig (die CLI liegt im Image).

## Subagents: Obergrenze, Tiefe, Hintergrund-Zählung und Wächter (Entscheidung 0049, Baustein B), Stand 2026-12-17, ohne Token

- **Geprüft (vitest, ohne CLI und ohne Token):**
  - das Hook-Skript (`src/subagent-guard.ts`, `GUARD_SCRIPT`) mit echtem `node` und JSON-Eingaben: Zähler über `PreToolUse` (Aufruf von `Agent`/`Task`, belegt einen Platz), `SubagentStart`, `SubagentStop` (gibt den Platz frei) und `PostToolUseFailure` (Aufruf scheiterte vor dem Start); `PostToolUse` gibt keinen Platz mehr frei, weil Hintergrund-Subagents nach dem frühen `tool_result` weiterlaufen. Der (`max`+1)-te gleichzeitige Aufruf und ein Aufruf mit `agent_id` (Tiefe 2) werden abgelehnt; parallele Aufrufe unter Sperre ohne Verlust; kaputte Eingabe oder kaputter Zähler ⇒ Ablehnung (fail closed)
  - Dateimodi (Skript 0444, Verzeichnis 0555, `state/` 0700, echter Lauf des Anlegeskripts) und Integritätsprüfung (SHA-256 des Skripts, Form des Zählers)
  - der Stream-Auswerter (mehr als `max` gleichzeitig, Verschachtelung über `parent_tool_use_id`, Hintergrund-Subagents bis zur Abschlussmeldung) mit **nachgebauten** Zeilen; ebenso die Übersetzung von `parent_tool_use_id` in `parentId` am `tool_call` (Baustein F, `test/translate.test.ts`): ob die CLI das Feld so liefert, bleibt mit der echten Messung (Baustein E) offen
  - Umgebung und `--settings` im Adapter mit Test-Prozess
- **Nicht belegt** (braucht einen echten Lauf mit Token, Baustein E):
  - ob der `PreToolUse`-Hook den `Agent`-Aufruf sicher ablehnt (`permissionDecision: deny`) und ob Hooks in Subagents feuern (`agent_id` in der Eingabe)
  - Eingabe von `SubagentStart`/`SubagentStop` (`agent_id`) und ob `SubagentStop` für jeden Subagent kommt
  - Form des Hintergrundstarts und der Abschlussmeldung im Strom
  - ob die Variablen `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` und `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` in CLI 2.1.330 wirken (laut Nachtrag der Entscheidung ab 2.1.63; die Messung zeigt in `init.tools` noch `Task`, der Hook-Matcher deckt `Agent|Task` ab)
  - ob die Zeitgrenze (`ws.spawn`) laufende Hintergrund-Subagents mitbeendet
  - ob `node` (Hook) und `sha256sum` (Integritätsprüfung) im Sandbox-Image liegen; fehlt eines davon, scheitert der Lauf (fail closed)
- **Annahme:** Die Umgebungsvariable ist die primäre Grenze, Hook und Stream-Auswerter sind Gegenprüfungen. Siehe `inbox/2026-12-17-subagents-b-befunde.md`.
- Der Mechanismus bleibt aus (`SUBAGENTS_ENABLED = false`, `capabilities.subagents = false`).

## Subagent-Definitionen über `--agents` (Entscheidung 0049, Baustein D): nicht mit echter CLI belegt

Belegt nur durch Tests mit Frontmatter-Fixtures und temporärem Git-Repo (`test/subagents.test.ts`): Definitionen kommen nur aus `refs/quine/default-branch` (und, falls vorhanden, `agents/` der Sammlung), das Frontmatter wird nach einer Allowlist gesäubert, `--agents` enthält nie `tools`. **Nicht belegt** (braucht Token): dass die CLI 2.1.330 `--agents` so annimmt, dass sie die Definitionen in `init.agents` zeigt und dass sie ohne `tools` höchstens die Rechte des Hauptlaufs erben. Die Funktion bleibt aus (`capabilities.subagents = false`).

## Baustein E: unbelegt (Freigabe der Subagents, Entscheidung 0049), Stand 2026-12-19

Die Freigabe (`capabilities.subagents` in `quine-plugin.json` und `SUBAGENTS_ENABLED` in `src/adapter.ts`) bleibt **aus**, bis ein manueller Lauf mit Token (Betreiber) hier als Abschnitt „Baustein E: belegt“ mit der CLI-Version (z. B. `CLI: 2.1.330`) und den Ergebnissen unten steht; `test/plugin.test.ts` wacht darüber. Ohne Token in der Sandbox ist nichts davon heute messbar.

- **Geprüft (vitest, ohne CLI):** `--settings` trägt bei aktiven Subagents feste Werte (`disableAllHooks: false`, `env` mit `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`), die weder Skill-Einstellungen noch eine feindliche `.claude/settings.json` des Arbeitsbaums im Plugin ersetzen (`test/subagent-settings.test.ts`). Obergrenze 4 an allen Stellen des Plugins.
- **Nicht belegt, zu messen:**
  - **Rangfolge:** Behandelt CLI 2.1.330 `--settings` gegenüber `.claude/settings.json` des Arbeitsbaums (`--setting-sources project`) vorrangig, für `env` und `disableAllHooks`? Messung: Projektdatei mit `disableAllHooks: true` und anderen `env`-Grenzen, Lauf mit einem `Agent`-Aufruf. Widerspricht sie: Rückfall „Projekt-Einstellungen ausblenden“ (wie `.claude/agents`), siehe `inbox/2026-12-18-subagents-e-offen.md`.
  - alle Punkte aus „Baustein B“ oben: Hook lehnt `Agent`-Aufruf ab, `SubagentStart`/`SubagentStop`, Form von Hintergrundstart und Abschlussmeldung, Wirkung der drei Variablen, Zeitlimit beendet Hintergrund-Subagents, `node` und `sha256sum` im Image
  - `modelUsage`/`total_cost_usd` mit Subagents und `parent_tool_use_id` im Strom (Baustein C); Werkzeugname `Agent` oder `Task`
