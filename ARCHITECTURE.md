# ARCHITECTURE

## Überblick

```
Browser ──► apps/web (Next.js, :3000) ──REST──► apps/server (:3001) ──Jobs/Ereignisse über API──► apps/worker
   └──────── WebSocket mit Ticket ────────────────┘
                                   │                                         │
                                   ├─ packages/core (Plugin-Host, Workflows) ├─ Sandbox je Lauf (Docker, Git-Worktree)
                                   └─ Storage-Plugin (SQLite)                └─ Agent-CLI mit Abo + MCP-Werkzeuge
```

- **Server** ist der einzige Schreiber der Datenbank und der einzige, der Jobs aus der Job-Tabelle zuteilt.
- **Worker** läuft dort, wo die Agent-CLIs angemeldet sind (Rechner oder eigener Server). Er braucht keinen Datenbankzugang.
- **Plugins** werden vom Plugin-Host im Server geladen. Agent- und Sandbox-Plugins werden zusätzlich im Worker geladen.

## Monorepo

```
apps/
  web/        Next.js 16 App Router, Tailwind, shadcn/ui (Port 3000)
  server/     Node 22+, TypeScript, Hono, WebSocket (Port 3001)
  worker/     Node 22+, TypeScript
  cli/        `pnpm quine`: Start, doctor, Abnahme (Node 22+, TypeScript)
packages/
  plugin-sdk/ Interfaces (Vertrag, nur mit Freigabe ändern)
  core/       Plugin-Host, Event-Bus, Workflow-Engine
plugins/
  agent-claude-code/
  sandbox-docker/
  scm-github/
  storage-sqlite/
  tracker-github-issues/
```

Werkzeuge: pnpm-Workspaces, TypeScript strict, vitest, eslint, Playwright für die UI.

## Plugin-Pakete

Jedes Plugin hat:

```
plugins/<name>/
  quine-plugin.json   Manifest (Typ PluginManifest)
  src/index.ts          export default PluginFactory<…>
  test/
```

Beispiel `quine-plugin.json`:

```json
{
  "name": "@quine/plugin-scm-github",
  "version": "0.1.0",
  "extensionPoint": "scm",
  "displayName": "GitHub",
  "permissions": { "network": ["api.github.com", "github.com"], "secrets": ["GITHUB_TOKEN"] },
  "configSchema": { "type": "object", "properties": { "defaultBase": { "type": "string", "default": "main" } } }
}
```

## packages/core

- **Plugin-Host** (`PluginHost`): sucht in `plugins/*` nach `quine-plugin.json`, prüft das Manifest mit zod (unbekannte Felder werden abgelehnt) und `configSchema` mit ajv. Die Konfiguration wird vor dem Laden des Codes geprüft; Defaults aus dem Schema werden eingesetzt. Ohne `configSchema` ist nur eine leere Konfiguration erlaubt. Einstieg: `exports["."]`/`main` aus `package.json`, sonst `dist/index.js`, sonst `src/index.ts`. Fehlerhafte Plugins landen in `failures`, die übrigen werden trotzdem geladen.
- **Rechte:** `ctx.secrets(name)` gibt nur Namen aus `permissions.secrets` an die Secret-Quelle weiter; alles andere wirft `PermissionDeniedError` (der Wert wird nie geloggt). `network`, `spawn` und `filesystem` stehen über `permissionsOf(name)` als Listen bereit; Sandbox und Worker setzen sie durch (`isHostAllowed`, `isSpawnAllowed`). Netzwerk-Einträge sind exakte Hosts oder `*.domain.tld` (gilt für Subdomains, nie für die Domain selbst; kein `*` allein, kein `*.tld`); Wildcards werden beim Laden als Warnung geloggt.
- **Event-Bus** (`TypedEventBus`): synchron, typisiert über `FactoryEvent`, `on`/`once`/`onAny` mit Abbestell-Funktion. Ein werfender Abonnent hält die anderen nicht auf; danach wirft `emit` den Fehler, außer es ist `onError` gesetzt (der Server setzt es, siehe Entscheidung 0001).
- **Workflow-Engine:** reine Funktion `next(task, event, automation, { hasApprovedPlan }) → TaskStatus` mit `WorkflowEvent` aus dem SDK, exakt nach der Tabelle in [docs/decisions/0001-runde-1.md](docs/decisions/0001-runde-1.md#zustandsübergänge-verbindlich). Verbotene Übergänge werfen `InvalidTransitionError`; `retry` ohne `hasApprovedPlan` wirft `MissingWorkflowContextError`.
- **Typen ohne Build:** `@quine/plugin-sdk` wird über die Export-Bedingung `source` (`customConditions` in `tsconfig.base.json`) direkt aus `src/` aufgelöst. `tsconfig.build.json` von `packages/core` schaltet sie ab und baut gegen das gebaute SDK (`pnpm -r build`).

## plugins/storage-sqlite

- **Treiber:** Drizzle über `better-sqlite3` (synchron, nativ). WAL, `foreign_keys = ON`, `busy_timeout` 5 s, `synchronous = NORMAL`. Konfiguration `path` (Standard `data/quine.db`, relativ zum Arbeitsordner des Servers; fehlende Ordner werden angelegt). Rechte: nur `filesystem: "data-dir"`.
- **Schema:** `projects`, `tasks`, `plans`, `runs`, `evidence`, `jobs` (`src/schema.ts`). UUIDs als Text, Zeitstempel als ISO-Text (UTC, mit Millisekunden), Arrays/Objekte als JSON-Text, optionale Felder als NULL. Fremdschlüssel ohne Kaskade: `tasks → projects`, `plans/runs → tasks`, `evidence → projects`.
- **Migrationen:** `pnpm --filter @quine/plugin-storage-sqlite db:generate` (drizzle-kit) schreibt nach `plugins/storage-sqlite/drizzle/`; die Dateien werden eingecheckt. `migrate()` führt sie aus, mehrfaches Aufrufen ist harmlos. Die Fabrik öffnet nur die Datenbank, der Server ruft `migrate()` beim Start auf.
- **Jobs:** `claim(kinds, lockMs)` läuft in `BEGIN IMMEDIATE` (ein Schreiber zugleich, auch über Verbindungen und Prozesse) und vergibt den ältesten fälligen Job: `status = queued` oder `locked` mit abgelaufener Sperre, `runAfter` erreicht. `attempts` zählt jede Vergabe. Jede Vergabe erzeugt einen neuen zufälligen `lockToken` (Spalte `lock_token`), der im `Job` zurückkommt.
- **Sperr-Token:** `complete(id, lockToken)` und `fail(id, lockToken, error, retryAfter?)` ändern den Job nur, wenn `id`, `lock_token` und `status = 'locked'` zugleich passen (eine einzige UPDATE-Anweisung, danach werden die betroffenen Zeilen geprüft). Unbekannte ID: `NotFoundError`; sonst, z. B. weil die Sperre abgelaufen ist und ein anderer Worker den Job inzwischen hat: `LockLostError` (mit `jobId`), der Job bleibt unverändert beim neuen Inhaber. Nach Abschluss ist `lock_token` NULL. `fail` mit `retryAfter` stellt den Job wieder in die Warteschlange (`runAfter = retryAfter`), ohne `retryAfter` ist er endgültig `failed`; die Meldung bleibt als `lastError` am Job lesbar. Eine Obergrenze für `attempts` setzt der Scheduler im Server.
- **`get` und `extend`:** `jobs.get(id)` liefert den Job in jedem Zustand (mit Token, `attempts`, `lastError`), z. B. nach einem Neustart des Servers; unbekannte ID: `undefined`. `jobs.extend(id, lockToken, lockMs)` ist der Herzschlag: Wie `complete` eine einzige UPDATE-Anweisung mit `id`, `lock_token` und `status = 'locked'`, sonst `NotFoundError` (unbekannte ID) bzw. `LockLostError`. Die neue Frist ist `jetzt + lockMs`, nie früher als die bisherige. Eine abgelaufene, aber noch nicht neu vergebene Sperre darf der Inhaber noch verlängern; ein anderer Inhaber (neuer Token) nicht.
- **Transaktionen:** `transaction(fn)` hält pro Verbindung eine Transaktion; andere Aufrufe am selben Provider warten, bis sie endet. Innerhalb von `fn` nur den übergebenen Provider benutzen. Verschachtelte Aufrufe sind Savepoints.

- **Mehrere Prozesse auf derselben Datei** (Entscheidung 0004, Punkt 3): Ein Test startet zwei echte Node-Prozesse auf einer Datenbank (`test/multiprocess.test.ts`, gegen den Build): 400 Jobs werden genau einmal vergeben, parallele Inserts in andere Tabellen laufen dazwischen ohne „database is locked“, und ein Prozess mit offener Schreibtransaktion lässt den anderen über `busy_timeout` warten, ohne dass er scheitert.

## plugins/sandbox-docker

`DockerSandboxProvider` (`SandboxProvider`, Kennung `docker`). Läuft im Worker, ruft die Programme `docker` und `git` ohne Shell auf (Argumentlisten, nie zusammengesetzte Befehle). Rechte laut Manifest: `spawn: ["docker", "git"]`, `filesystem: "workspace"`.

**`create({ repoUrl, branch, image?, networkAllow, mounts?, gitEnv? })`** (Reihenfolge; scheitert ein Schritt, wird alles bis dahin Angelegte entfernt):

1. Eingaben prüfen, bevor etwas passiert: `repoUrl` nur `https://`, `http://`, `ssh://`, `git://` oder `user@host:pfad` (lokale Pfade nur mit `allowLocalRepos`, nie `ext::`), `branch` ein gültiger Branch-Name ohne führendes `-`, `networkAllow` nur Hostnamen oder `*.domain.tld` (keine IPs, kein `*`), Mounts siehe unten.
2. Docker-Dienst erreichbar (`docker version`), sonst `docker_unavailable`, ohne zu klonen. Fehlt das Standard-Image `quine-sandbox:latest`, wird es aus `plugins/sandbox-docker/image/` gebaut (`autoBuildImage`).
3. **Klon** in `<workDir>/<id>` auf dem Host (`git clone`, ohne Vorlagen-Hooks, ohne Rückfragen), Branch ausgecheckt oder neu vom Standard-Branch angelegt. Zugangsdaten in `repoUrl` (z. B. aus `ScmProvider.cloneUrl`) gelten nur für den Klon; danach steht in `origin` die URL ohne Zugangsdaten. Fehlermeldungen schwärzen sie. **`gitEnv`** (Entscheidung 0012, Punkt 2; z. B. aus `ScmProvider.gitAuth`) ist zusätzliche Umgebung **nur für die Git-Prozesse des Klons auf dem Host**, damit auch private Repos klonbar sind (Beispiel: `GIT_CONFIG_*` mit einem Authorization-Header). Sie kommt nie in den Container, nie in Argumente, nie in Logs; ihre Werte (auch die Base64-Form und das Token darin) werden aus Fehlermeldungen entfernt; die festen Schutzvariablen (`GIT_TERMINAL_PROMPT`, `GIT_ALLOW_PROTOCOL` …) lassen sich damit nicht überschreiben. Das zurückgegebene `Workspace.hostPath` ist der Ordner des Klons auf dem Host (`<workDir>/<id>`), damit der Worker dort committen und pushen kann.
4. **Netz:** ein internes Docker-Netz (`--internal`, ohne Gateway) je Sandbox. Bei nicht leerer `networkAllow` zusätzlich ein Egress-Proxy-Container (`image/egress-proxy.mjs`), der im internen Netz startet und danach als Einziger an einem zweiten Netz mit Zugang nach außen hängt. Die Sandbox bekommt `HTTP(S)_PROXY` auf den Proxy. Bei leerer `networkAllow` gibt es keinen Proxy und die Sandbox hat gar kein Netz.
5. **Container:** `--cap-drop ALL`, `no-new-privileges`, `--init`, Grenzen für Speicher, CPU und Prozesse (Standard: `memory` 8g, `cpus` 4, `pidsLimit` 4096; auf kleinen Hosts können Docker-Fehler auftreten, dann in der Konfiguration senken), Dateisystem schreibgeschützt (`readOnlyRootfs`), beschreibbar nur der Klon als `/workspace`, `/tmp` und `/home/agent` (tmpfs). Auf Linux läuft der Prozess mit der UID des Workers, damit der Klon sich wieder löschen lässt. Keine Ports, kein `--privileged`, kein Docker-Socket. Das Standard-Image enthält `pnpm` in der Version aus `packageManager` (corepack, beim Bauen vorbereitet, `COREPACK_HOME=/opt/corepack`); es läuft ohne Netz-Download auch mit schreibgeschütztem Dateisystem.
6. **Mounts:** nur absolute, vorhandene Quellen; Ziele absolut und normalisiert, nie `/` oder unter `/workspace`; kein Docker-Socket; keine Zeichen, mit denen sich Optionen einschleusen ließen. Mounts sind **schreibgeschützt**, außer die Quelle liegt unter einem Eintrag von `writableMountRoots` (Standard: keiner), damit CLI-Anmeldeordner nie beschreibbar werden.

**Egress-Proxy:** erlaubt nur Hosts aus `networkAllow` (exakt oder `*.domain` für Subdomains, nie die Domain selbst) und nur die Ports aus `allowedPorts` (80, 443): `CONNECT` für HTTPS, absolute URL für HTTP. Er löst den Namen selbst auf und verbindet nur zu **öffentlichen** Adressen (kein Loopback, keine privaten oder Link-Local-Bereiche, keine Cloud-Metadaten, DNS-Rebinding hilft nicht), IP-Adressen als Ziel sind verboten, alles andere ist 403. Das Protokoll (`docker logs <proxy>`) enthält nur `ALLOW|DENY <Art> host:port`, nie Pfade oder Parameter. Reine Node-Standardbibliothek, ohne Abhängigkeiten.

**Grenzen:** Die Sperre gilt für ausgehenden Verkehr der Sandbox, nicht für das Klonen (läuft auf dem Rechner des Workers). Es gibt nur HTTP(S) über den Proxy; Git über SSH und andere Protokolle gehen nicht. Der Proxy sieht bei HTTPS nur Host und Port, nicht den Inhalt: Eine Allowlist ist so sicher wie ihre Einträge (ein erlaubter Host mit Upload-Funktion wie `github.com` lässt sich auch zum Hochladen missbrauchen). IPv6 und rootless Docker/Podman sind nicht behandelt. Siehe `inbox/`.

**`exec(cmd, { timeoutMs })`:** `docker exec` mit `timeout -k 5 <Sekunden>` im Container (ein Abbruch des Docker-Clients würde den Befehl nicht beenden). Zeitüberschreitung: Exitcode `124` und ein Hinweis in `stderr`. Ausgabe je Strom höchstens 10 MiB. Standard-Zeitlimit `defaultTimeoutMs` (10 Minuten).

**`spawn(cmd, { env?, stdin?, timeoutMs? })`** (`Workspace.spawn`, für Agent-CLIs mit JSON-Stream): `docker exec -i` im Sandbox-Container. stdout kommt zeilenweise und fortlaufend als `lines` (CRLF entfernt, UTF-8 über Blockgrenzen heil, Zeilen bis 16 MiB), stderr gesammelt (letzte 64 KiB), `wait()` liefert den Exitcode (124 bei Zeitlimit; durch Signal beendet: 143/137), `stdin` wird geschrieben und dann geschlossen. **`env` steht nie auf einer Befehlszeile:** Der Docker-Client bekommt nur `--env NAME` und liest den Wert aus seiner eigenen Umgebung, damit er weder in der Prozessliste des Hosts noch im Log noch in `docker inspect` auftaucht (Namen, die den Docker-Client selbst beeinflussen, wie `PATH`, `HOME`, `DOCKER_*`, `HTTPS_PROXY`, `LD_*`, sind verboten). Im Container startet ein kleines `sh`, das seine PID in `/tmp/quine-spawn-<uuid>.pid` schreibt und den Befehl dann ersetzt (`exec`); darüber erreicht `kill()` den Prozess im Container: SIGTERM, nach 5 s SIGKILL, zuletzt der Docker-Client selbst. Ein Zeitlimit läuft im Container (`timeout -k 5`) und zusätzlich als Notbremse am Client. `kill()` trifft den Hauptprozess; seine Kindprozesse laufen bis zum `destroy` weiter.

**`destroy(id)`:** entfernt Container, Proxy, beide Netze und den Klon. Alle Namen leiten sich aus der ID ab (nur UUIDs sind erlaubt), deshalb funktioniert das auch nach einem Neustart des Workers und ohne vorheriges `create`. Idempotent; „No such …“ ist kein Fehler, andere Fehler werden am Ende gesammelt gemeldet. Den Klon leert `destroy` unter Windows und macOS (`cleanupInContainer: "auto"`, auch `always`/`never`) zuerst in einem kurzlebigen Container (`find /cleanup -mindepth 1 -delete`, ohne Netz, ohne Rechte, nur dieser Ordner eingehängt, Benutzer wie die Sandbox) und entfernt danach den leeren Ordner auf dem Host: Links, die pnpm im Container anlegt, kann Windows vom Host aus nicht löschen (EPERM), und das Löschen über die Dateifreigabe ist sehr langsam. Scheitert der Container, versucht es der Host trotzdem; gemeldet wird nur, was danach übrig bleibt. `list()` nennt alle übrig gebliebenen Sandboxes (Docker-Labels `quine.managed`, Ordner im `workDir`).

**Image** (`image/Dockerfile`, Entscheidung 0008, Punkt 5): `node:22-bookworm-slim` **per Digest festgelegt** (`@sha256:be979e55…`, abgefragt am 2026-12-06) mit Git und den Agent-CLIs auf **festen Versionen**: `@anthropic-ai/claude-code` 2.1.330, `@openai/codex` 0.174.0 (Build-Argumente `CLAUDE_CODE_VERSION`, `CODEX_VERSION` für Versuche). Aktualisiert wird bewusst per Pull Request; `test/image.test.ts` hält fest, dass nichts auf `latest` steht. Benutzer `agent` (UID 1000). Bauen: `pnpm --filter @quine/plugin-sandbox-docker image:build` oder automatisch beim ersten `create`.

**Tests:** Der Egress-Proxy, der Klon (echtes Git mit lokalen Repos), die Eingabeprüfung und die Docker-Aufrufe (gegen einen Fake, der jeden Aufruf aufzeichnet) laufen ohne Docker. Die Integrationstests (`test/integration.test.ts`: create → `git status` → destroy, Schreibrechte, Zeitlimit, nicht erreichbare Hosts, Aufräumen nach Fehlern) laufen nur, wenn ein Docker-Dienst läuft, und werden sonst übersprungen. `QUINE_TEST_INTERNET=1` schaltet zusätzlich einen Test mit echtem Internetzugriff dazu. Zu `spawn`: Unit-Tests gegen einen Fake (`test/spawn.test.ts`) und Integrationstests mit echtem Docker (Streaming mit Pausen, Zeitlimit, `kill` mit und ohne SIGTERM-Behandlung, `env` nicht in `docker inspect`). Ergebnisse der Läufe mit echtem Docker: `plugins/sandbox-docker/VERIFIED.md`.

## plugins/agent-claude-code

`ClaudeCodeAdapter` (`AgentAdapter`, Kennung `claude-code`, Entscheidung 0008). Startet die offizielle CLI `claude` **in der Sandbox** über `ws.spawn` und übersetzt ihren JSON-Stream in `AgentEvent`s. Geprüft gegen Claude Code **2.1.330**. Rechte laut Manifest: `network: ["api.anthropic.com"]`, `spawn: ["claude"]`, `secrets: ["CLAUDE_CODE_OAUTH_TOKEN"]`. Ausführlich (Aufruf mit allen Flags, Liste der freigegebenen Werkzeuge mit Begründung, Format der Stream-Ereignisse, Limits): `plugins/agent-claude-code/README.md`.

- **Aufruf:** `claude -p --output-format stream-json --verbose --session-id <runId> --no-session-persistence --mcp-config <…> --strict-mcp-config --setting-sources project --permission-prompts none --allowedTools <Liste> [--model] [--effort]`. Prompt über stdin. `--verbose` ist Pflicht (die CLI meldet es sonst, aufgezeichnet). Nie `--bare` (liest kein Abo-Token) und nie `--dangerously-skip-permissions`.
- **Anmeldung:** langlebiges Abo-Token (`claude setup-token`) als Secret `CLAUDE_CODE_OAUTH_TOKEN`, nur diesem Prozess als `env` mitgegeben. `CLAUDE_CONFIG_DIR` zeigt auf ein frisches Verzeichnis auf tmpfs (`mktemp -d /tmp/quine-claude-XXXXXX`, nach dem Lauf gelöscht); der Anmeldeordner des Hosts wird nicht eingehängt. Das Token steht in keinem Ereignis, Log oder Argument.
- **Freigaben:** feste `--allowedTools`-Liste (`Read, Glob, Grep, Edit, Write, NotebookEdit, Bash` plus `mcp__<server>`), alles andere wird automatisch abgelehnt und als `approval_request` gemeldet (kein Fehler). Die Sicherheitsgrenze ist die Sandbox.
- **MCP:** `AgentTask.mcpServers` als JSON; mit Servern liegt es als Datei im Konfigurationsverzeichnis (Umgebungswerte der Server kommen so nie auf eine Befehlszeile), ohne Server steht `{"mcpServers":{}}` inline.
- **Ereignisse:** `message`, `tool_call`, `file_change` (nach erfolgreichem `Write`/`Edit`/`NotebookEdit`), `approval_request`, `usage` (Tokens; bei Limit `limitHit` mit `resetsAt`, wenn der Stream eine eindeutige Zeit nennt), `done`. Genau ein `done` je Lauf, auch bei Abbruch, Zeitlimit und Absturz der CLI.
- **`cancel(runId)`** beendet den Prozess über `kill()`; **`detect()`** meldet `installed: true` mit der Version aus der Konfiguration `imageVersion` (Standard `2.1.330`), wenn das Secret gesetzt ist, unabhängig davon, ob `claude` auf dem Rechner des Workers liegt (die CLI läuft im Image der Sandbox; der Worker prüft die Version dort beim Start, Entscheidung 0009); `auth` ist `subscription` bei gesetztem Token, sonst `none` (Wert nie ausgegeben).
- **Echter Lauf:** `scripts/try-run.ts` (`pnpm --filter @quine/plugin-agent-claude-code try-run`), Ergebnis in `plugins/agent-claude-code/VERIFIED.md`. Ohne Token geprüft: alle Flags, Pflicht von `--verbose`, aufgezeichnete Fehler-Streams, Verdrahtung gegen die echte Sandbox mit einem Ersatz-`claude`. Noch nicht belegt: ein authentifizierter Lauf, das echte Limit-Format.

## plugins/scm-github

`GithubProvider` (`ScmProvider`, Kennung `github`) über Octokit (`@octokit/rest`). Rechte laut Manifest: `network: ["api.github.com", "github.com"]`, `secrets: ["GITHUB_TOKEN"]`; Konfiguration `defaultBase` (Standard `main`, Basis der Pull Requests; der Server liest sie aus der aufgelösten Konfiguration des Plugins). Das Token wird erst bei einem Aufruf gelesen, nicht beim Laden.

- **`repoUrl`** darf nur `https://github.com/<owner>/<repo>` sein (mit oder ohne `.git`); andere Hosts, `http`, `ssh`, Zugangsdaten, Port, Anfrage oder weitere Pfadteile werden abgelehnt (`ScmError`).
- **`cloneUrl`** liefert `https://github.com/<owner>/<repo>.git`, nie mit Zugangsdaten. **`gitAuth`** liefert `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>` (Entscheidung 0011, Punkt 1).
- **`openPullRequest`** (`pulls.create`; `head` = Branch, `base`, Titel, Text). Gibt es für den Branch schon einen offenen PR (HTTP 422), wird er gesucht und zurückgegeben: ein Wiederholen ist unschädlich. **`getPullRequest`** meldet `open`, `closed` oder `merged` (`merged` oder `merged_at`). **`comment`** schreibt unter die PR-Nummer (`issues.createComment`).
- **Fehler** sind `ScmError` mit klarer deutscher Meldung (HTTP-Status, Text von GitHub, Hinweis für 401/403/404; Netzfehler als „nicht erreichbar“). Das Token (und seine Base64-Form) wird aus jeder Meldung entfernt; Octokit-Fehler werden nie unverändert weitergereicht. Jeder Aufruf hat ein Zeitlimit von 30 s. Octokit schreibt nie selbst auf die Konsole: sein Logging (auch die erwartete 422 bei einem vorhandenen PR) geht über das Logging des Plugins, auf Stufe `debug`, ohne Token.
- **Tests:** gegen eine gemockte API mit msw (`msw/node`). Begründung: msw fängt `fetch` auf Netzwerkebene ab, also so, wie Octokit es wirklich aufruft (Anfrage, Header, Statuscodes, Fehlerantworten), und braucht keinen Eingriff in den Code; `nock` ist auf `http`/`https` ausgelegt. Ein echter Lauf steht in `plugins/scm-github/VERIFIED.md`. `try-pr` prüft dabei auch den Klon eines (privaten) Repos über `SandboxProvider.create({ gitEnv })` mit dem Docker-Plugin (`--no-sandbox` überspringt das).

## plugins/tracker-github-issues

`GithubIssuesProvider` (`TrackerProvider`, Kennung `github-issues`) über Octokit, im Aufbau wie `plugins/scm-github`. Rechte laut Manifest: `network: ["api.github.com"]`, `secrets: ["GITHUB_TOKEN"]`; keine Konfiguration. Das Token wird erst bei einem Aufruf gelesen. Benötigte Token-Rechte: Issues „Read and write“ (fein granuliertes Token). `parseWebhook` fehlt bewusst (Phase 2).

- **`externalId`** ist `owner/name#nummer`, `project` ist `owner/name`; strenge Prüfung, ungültige Werte werfen `TrackerError` ohne API-Aufruf.
- **`listIssues`**: `issues.listForRepo` mit `state=open`, `labels`, `since`, `per_page=100`; Pull Requests (Feld `pull_request`) werden herausgefiltert. Die Paginierung folgt dem `next`-Link, nicht der Seitengröße.
- **`comment`** / **`link`**: `issues.createComment`; `link` schreibt `[Titel](url)` mit maskiertem Titel, nur `http`/`https`.
- **`setStatus`**: genau ein Label `quine:<status>`. Ablauf: Issue lesen, Ziel-Label im Repo sicherstellen (anlegen bei 404, 422 `already_exists` wird toleriert), Ziel-Label setzen, dann fremde `quine:`-Labels entfernen (404 wird toleriert). So steht bei einem Abbruch nie kein Label da, und eine Wiederholung stellt den Zustand her. `done` schließt das Issue (`completed`), `cancelled` ebenso (`not_planned`). Bei anderen Status wird ein geschlossenes Issue nicht wieder geöffnet (Annahme, nicht vorgegeben).
- **Fehler** sind `TrackerError` mit deutscher Meldung (HTTP-Status, Text von GitHub, Hinweis für 401/403/404, Netzfehler als „nicht erreichbar“); das Token (und seine Base64-Formen) wird aus jeder Meldung entfernt. Zeitlimit 30 s je Aufruf; Octokit-Logging nur auf `debug`.
- **Tests:** msw (`msw/node`) wie bei `scm-github`: alle Methoden, Paginierung, Pull Requests filtern, Labels anlegen und ersetzen, Fehler 401/403/404, Manifest und Laden über den Plugin-Host.

## apps/server

Hono mit `@hono/node-server` (WebSocket über dessen eingebaute `upgradeWebSocket` und `ws`). `src/main.ts` startet, `startQuine()` verdrahtet alles ohne Port (für Tests), `createApp()` baut die HTTP-App.

**Start und Konfiguration** (Umgebungsvariablen, dazu optional `<QUINE_DATA_DIR>/.env`; echte Variablen haben Vorrang, leere zählen als nicht gesetzt):

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `QUINE_DATA_DIR` | `data/` im Hauptverzeichnis des Repos | Datenordner (der Standard hängt nicht vom Arbeitsverzeichnis ab; ein gesetzter relativer Wert gilt ab dem Arbeitsverzeichnis), absolut aufgelöst und angelegt; enthält `quine.db`, `plugins.json`, `intake.json`, `runs/`, `.env`. Server, Worker und `pnpm quine` benutzen denselben |
| `QUINE_WORKER_TOKEN` | – | Bearer-Token der Worker-API; ohne Token ist die Worker-API abgeschaltet (404) |
| `QUINE_HOST`, `QUINE_PORT` | `127.0.0.1`, `3001` | Adresse. Alles außer `127.0.0.1`, `localhost`, `::1` startet nur mit `QUINE_UI_TOKEN` |
| `QUINE_UI_TOKEN` | – | Bearer-Token für `/api` und `/events` (Pflicht bei nicht lokaler Adresse, sonst optional). Für `/events` braucht ein Browser ein Ticket (siehe unten); `?access_token=` gibt es nicht mehr. `/health` bleibt offen. Eine richtige Anmeldung ist eine eigene Entscheidung |
| `QUINE_WEB_ORIGIN` | `http://localhost:3000`, `http://127.0.0.1:3000` | Erlaubte Ursprünge (`Origin`) für den WebSocket `/events`, kommagetrennt; andere Ursprünge bekommen 403 (Entscheidung 0013, Punkt 2) |
| `QUINE_RUN_LOG_MAX_BYTES` | 5 MB | Höchstgröße des Verlaufs der Lauf-Ereignisse je Lauf |
| `QUINE_MAX_ATTEMPTS` | `3` | Höchstzahl Vergaben je Job |
| `QUINE_LOCK_MS` | 5 Minuten | Dauer der Job-Sperre je Vergabe und je Herzschlag |
| `QUINE_RETRY_DELAY_MS` | 30 s | Wartezeit bis zum nächsten Versuch nach `fail` |
| `QUINE_RESUME_DELAY_MS` | 30 s | Wartezeit, wenn ein pausierter Lauf wegen voller Auslastung noch nicht fortgesetzt werden kann |
| `QUINE_LIMIT_FALLBACK_MS` | 15 min | Wartezeit nach `limitHit` ohne gültiges `resetsAt` |
| `QUINE_PR_POLL_MS` | 60 s | Abstand der Abfragen offener Pull Requests (`in-review`); `0` schaltet sie ab |
| `QUINE_INTAKE_POLL_MS` | 120 s | Abstand der Abfragen der Ticketsysteme (Ticket-Annahme); `0` schaltet die Abfrage ab |
| `QUINE_WEB_PUBLIC_URL` | `http://localhost:3000` | Adresse der Web-UI, wie der Betreiber sie erreicht; steht in Kommentaren an Tickets (`<Adresse>/tasks/<id>`). `http`/`https`, ohne Zugangsdaten, ein Schrägstrich am Ende wird entfernt |
| `QUINE_PLUGINS_DIR`, `QUINE_STORAGE_PLUGIN` | `plugins/` des Repos, `@quine/plugin-storage-sqlite` | Wo und welches Storage-Plugin |

- Der Server lädt über den Plugin-Host das Storage-Plugin mit absolutem `path = <QUINE_DATA_DIR>/quine.db` (nicht über `plugins.json` änderbar) und ruft `migrate()` auf. Er ist der einzige Schreiber der Datenbank. Secrets kommen über `envSecretSource` aus Umgebung und `.env`; sie stehen weder in Logs noch in API-Antworten. Weitere Storage-Plugins werden übersprungen, andere Plugins, die nicht laden, stehen mit Fehler in `GET /api/plugins`.
- Plugin-Konfiguration (ohne Secrets) liegt in `<QUINE_DATA_DIR>/plugins.json`; der Server liest sie beim Start und schreibt sie atomar bei `PUT`. Neue Werte gelten ab dem nächsten Start (`restartRequired`).
- Der Event-Bus hat `onError`: Fehler eines Abonnenten werden geloggt und als `FactoryEvent` `{ type: "server.error", message, source, at }` über den Bus gesendet (die UI bekommt es über `/events`), nie an den Aufrufer. Dasselbe gilt für unerwartete Fehler der API (HTTP 500, `source: "api"`). `message` ist nur die erste Zeile (kein Stacktrace), auf 300 Zeichen gekürzt, Worker-Token, UI-Token und die Werte der Secrets geladener Plugins sind durch `***` ersetzt. Ein Abonnent von `server.error`, der selbst wirft, wird nur geloggt.

**Workflow:** Jede Statusänderung läuft über `next()` aus `@quine/core` (`TaskWorkflow`) und erzeugt `task.status` mit `via` und optional `reason`; verbotene Übergänge sind HTTP 409. Jede Aktion ist eine Transaktion, Ereignisse gehen erst nach dem Commit raus. Neue Aufgaben gehen sofort über `triage` und `triaged` nach `planning` (Phase 1 hat keinen Triage-Agenten). Wird ein Plan im Autopilot automatisch freigegeben, bekommt er `approval.by = "autopilot"`, damit `retry` später direkt nach `queued` führt. **Ausnahme Ticket-Annahme:** Für Aufgaben mit `source.kind = "tracker"` übergibt `TaskWorkflow` an `next()` die Stufe `semi-auto`, wenn das Projekt `autopilot` hat: Der Plan braucht immer die Freigabe eines Menschen (`plan-ready` → `awaiting-approval`), weil Issue-Texte fremde Eingaben sind. Auch Änderungswünsche führen dort nach `planning`.

**REST (`/api`, für die UI):** `GET/POST /projects` (Felder u. a. `trackerPlugin`, optional, und `intakeLabel`, Standard `quine`), `GET/PATCH /projects/:id` (`trackerPlugin` ändern; `null` entfernt das Ticketsystem; ein nicht geladenes oder falsches Plugin ist 400 `unknown_tracker_plugin`); `GET/POST /tasks`, `GET /tasks/:id`, `POST /tasks/:id/{cancel,retry,start}`, `GET /tasks/:id/{plans,runs}`; `GET /plans`, `GET /plans/:id`, `POST /plans/:id/{approve,reject}` (Ablehnen verlangt `comment`, danach `replan`); `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events` (Verlauf); `POST /tasks/:id/request-changes`; `POST /events-ticket`; `GET /plugins` (mit `configSchema` und `secrets: [{ name, set }]`, nie Werte), `GET|PUT /plugins/<name>/config`. Aufgaben haben zusätzlich `blockedBy: [{ id, status }]`: die Abhängigkeiten, die `cancelled` oder `failed` sind (leer bei erledigten und abgebrochenen Aufgaben). Solche Aufgaben bleiben stehen, der Server bricht sie nicht ab. Fehler: `{ "error": { code, message, details? } }`.

**Für die Web-UI (Entscheidung 0013, Punkt 2):**

- **WebSocket `/events`:** Browser können dort keinen Header setzen, und das UI-Token gehört nicht in eine URL. Die Web-UI holt deshalb über ihren eigenen Server `POST /api/events-ticket` → `{ ticket, expiresAt }`: zufällig, **60 Sekunden** gültig, **einmal** nutzbar, nur im Arbeitsspeicher (`TicketStore`). `/events?ticket=…` nimmt es an. Mit `QUINE_UI_TOKEN` braucht die Verbindung ein Ticket oder den Bearer-Header (Skripte); ohne UI-Token (lokal) ist `/events` offen. `?access_token=` ist entfernt. Hat die Anfrage einen `Origin`-Header, muss er in `QUINE_WEB_ORIGIN` stehen (sonst 403, vor der Prüfung des Tickets); Clients ohne `Origin` sind keine Browser.
- **Verlauf der Lauf-Ereignisse** (`RunHistory`): Der Server schreibt jedes `run.event` als JSON-Zeile `{ at, event }` nach `<QUINE_DATA_DIR>/runs/<runId>.jsonl` (je Lauf nacheinander, in Reihenfolge; Ereignisse sind Protokoll, keine Domänendaten, die Datenbank bleibt frei davon). Ab `QUINE_RUN_LOG_MAX_BYTES` (5 MB) kommt eine Abschlusszeile `{ truncated: true }` und nichts mehr; das gilt auch nach einem Neustart. `GET /api/runs/:id/events` → `{ events: [{ seq, at, event }], truncated }`, auch nach einem Neustart des Servers lesbar (die Datei bleibt), unbekannter Lauf 404.
- **`seq` und `at` je Lauf-Ereignis** (Entscheidung 0014, Punkte 7 und 8): Der Server vergibt beim Annehmen (`POST /runs/:id/events`) je Ereignis eine fortlaufende Nummer `seq` (je Lauf ab 1; `RunHistory.reserve`, nach einem Neustart aus der Datei fortgesetzt, auch bei gekürztem Verlauf) und die Zeit `at`. Beides steht im `run.event` auf dem Event-Bus und damit über den WebSocket, und als `{ at, seq, event }` im Verlauf; Zeilen alter Verläufe ohne `seq` zählen der Reihe nach. So kann die Web-UI Verlauf und Live-Ereignisse über `seq` zusammenführen und Uhrzeiten zeigen.
- **Änderungen anfordern:** `POST /api/tasks/:id/request-changes` `{ comment }` (Pflicht, höchstens 10 000 Zeichen) → `changes-requested` über `next()` (nur aus `in-review`, sonst 409): Suggest und Semi-Auto gehen nach `planning`, Autopilot nach `queued`. Der Kommentar wird als Abschnitt „Änderungswunsch (<Zeit>): …“ an den Text der Aufgabe gehängt, den Planer und Umsetzer beide im Prompt haben (so erreicht er auch den Autopilot, der nicht neu plant), und als Kommentar an den PR geschrieben (`prCommented`; scheitert das, wird es nur geloggt).

**Worker-API (`/worker`, Bearer-Token):**

- `POST /claim` `{ kinds?: ("plan"|"build")[], agent? }` → `{ job (mit lockToken), run, task, project, plans }` oder 204.
- `POST /runs/:id/events` nimmt ein `AgentEvent`, eine Liste oder `{ events }` an und verteilt sie als `run.event` (`approval_request` zusätzlich als `approval.requested`). Antwort `{ accepted, cancel }`; `cancel: true` heißt: Lauf wurde abgebrochen, der Agent soll stoppen. Jeder Aufruf trägt die Header `X-Quine-Job-Id` und `X-Quine-Lock-Token` (fehlen sie: 400) und verlängert die Sperre des Jobs über `jobs.extend` mit dem Token des Workers um `QUINE_LOCK_MS`. Falsches Token, abgelaufene oder anderweitig vergebene Sperre: 409 (der Worker bricht den Lauf ab); gehört der Job nicht zum Lauf: 400; unbekannter Job: 404. `?jobId=` gibt es nicht mehr. Ein bereits abgebrochener Lauf antwortet `cancel: true`, bevor das Token geprüft wird.
- `POST /jobs/:id/heartbeat` `{ lockToken }` → `{ lockedUntil, cancel }` für lange stille Phasen. Falscher Token oder verlorene Sperre: 409; `cancel: true`, wenn der Lauf inzwischen abgebrochen wurde.
- `POST /jobs/:id/complete` `{ lockToken, result?: { plan?, summary?, push?, files? } }`: bei `plan`-Jobs ist `result.plan` Pflicht (wird gespeichert, `plan-ready`). Bei `build`-Jobs ist `result.push = { branch, commit }` Pflicht (fehlt es oder passt der Branch nicht zu `quine/<taskId>`: 400, der Job bleibt gesperrt); der Server öffnet den Pull Request (siehe unten), speichert ihn am Lauf und setzt die Aufgabe auf `in-review`. `result.files` (geänderte Dateien) dient nur dem PR-Text. Antwort bei build: `{ pullRequest: { number, url } }`. Lehnt der Hoster ab: 422 `pull_request_failed` (Meldung ohne Token), nichts wird gespeichert, der Worker lässt den Job fehlschlagen.
- `POST /jobs/:id/fail` `{ lockToken, error }` → `{ retry, attempts, retryAfter? }`. Token, Versuche (`attempts`) und Lauf liest der Server aus dem Job (`jobs.get`, die Lauf-ID steht im `payload`); er braucht dafür keinen Arbeitsspeicher und funktioniert nach einem Neustart unverändert.
- `LockLostError` (falscher Token, abgelaufene Sperre, Job schon abgeschlossen oder wegen Abbruch/Limit-Pause geschlossen) → 409 `lock_lost`; unbekannte ID → 404.

**Scheduler** (`Scheduler.pickNext`) arbeitet „auf Zug“: Erst wenn ein Worker `claim` ruft, wird die beste Aufgabe zu Lauf und Job. Zuerst werden fällige Jobs im Speicher vergeben (Wiederholungen, Fortsetzungen), sonst wird neu eingeplant:

- Aufgaben in `planning` (Job `plan`) und `queued` (Job `build`), sortiert nach Priorität (0 = höchste), dann nach Alter.
- `maxParallelRuns` je Projekt: Läufe `queued` und `running` zählen (Plan- und Build-Läufe zusammen); `limit-paused` zählt nicht. Eine Aufgabe mit offenem Lauf (auch `limit-paused`) bekommt keinen zweiten.
- `dependsOn`: Nur `build` wartet, bis alle Abhängigkeiten `done` sind; geplant werden darf vorher. Ist eine Abhängigkeit `cancelled` oder `failed`, bleibt der Build stehen (siehe `blockedBy`).
- Versuche: `fail` ohne Ende der Versuche stellt den Job mit `retryAfter` neu ein (Lauf `queued`). Ab `maxAttempts` wird der Job endgültig `failed` (`fail()` ohne `retryAfter`), der Lauf `failed` und die Aufgabe geht mit `step-failed` (Planung) bzw. `run-failed` (Build) nach `failed`. Abgelaufene Sperren zählen als Versuch: wird ein Job zum `maxAttempts + 1`-ten Mal vergeben, ist er sofort endgültig fehlgeschlagen.
- `usage.limitHit`: Lauf `limit-paused`, Build-Aufgabe über `run-paused` zurück nach `queued`, der alte Job wird geschlossen und ein neuer mit `runAfter = resetsAt` eingereiht (verbraucht keinen Versuch). Bei der Fortsetzung läuft derselbe Lauf weiter; ist das Projekt dann voll, wird er um `QUINE_RESUME_DELAY_MS` verschoben.
- Abbrechen (`cancel`) bricht offene Läufe ab. Ist der Job im Zwischenspeicher bekannt, wird er sofort geschlossen; sonst läuft seine Sperre aus und er wird bei der nächsten Vergabe verworfen (wie alle Jobs, deren Lauf beendet oder deren Aufgabe nicht mehr im passenden Zustand ist). Bis dahin melden Events und Herzschlag `cancel: true`.
- Der Zwischenspeicher `Lauf → Job` ist nur eine Beschleunigung (für Abbruch und Aufräumen); der Worker nennt den Job in jedem Aufruf, für Korrektheit zählt allein der Job in der Datenbank.

**Pull Requests** (`PullRequests`, Entscheidung 0011, Punkte 2 bis 4):

- **Öffnen:** Beim `complete` eines build-Jobs prüft der Server zuerst (ohne Transaktion), dass der Job dem Aufrufer noch gehört (Token), dann ruft er `ScmProvider.openPullRequest` auf (Basis `defaultBase` des SCM-Plugins des Projekts, Titel = Titel der Aufgabe, Text = Ziel, Plan, geänderte Dateien, Zusammenfassung des Agents, „Erstellt von Quine, Aufgabe <taskId>“). Aufrufe an den Hoster laufen nie innerhalb einer Datenbank-Transaktion. Danach folgt die Transaktion: `run.pullRequest = { number, url }`, Lauf `succeeded`, `run-succeeded` → `in-review`.
- **Weiterbenutzen:** Hat ein früherer Lauf der Aufgabe schon einen PR und ist er noch offen, wird kein zweiter geöffnet; der Server kommentiert den vorhandenen (neuer Commit, Zusammenfassung). War er inzwischen gemergt oder geschlossen, wird ein neuer geöffnet.
- **Speicherung:** `pullRequest` ist eine Spalte (`runs.pull_request`, JSON) des Storage-Plugins. Das Feld ist `Run.pullRequest` im SDK (Entscheidung 0012, Punkt 1). `GET /api/runs` und `/api/tasks/:id/runs` liefern `pullRequest` am Lauf, `GET /api/tasks` und `/api/tasks/:id` an der Aufgabe (`TaskView.pullRequest`: PR des jüngsten Laufs, der einen hat).
- **Abfrage statt Webhooks (Phase 1):** Alle `QUINE_PR_POLL_MS` fragt der Server für jede Aufgabe in `in-review` `getPullRequest` ab. `merged` → Ereignis `merged` (Aufgabe `done`), geschlossen ohne Merge → `pr-closed` (`cancelled`), beides über `tryApply`/`next()` (hat ein Mensch die Aufgabe inzwischen anders bewegt, bleibt es dabei). Ein Fehler bei einer Aufgabe (Hoster nicht erreichbar) wird geloggt und hält die anderen nicht auf. `main.ts` startet die Abfrage; `startQuine` allein nicht.
- **Projekt anlegen:** `POST /api/projects` prüft `repoUrl` gegen das SCM-Plugin des Projekts: Das Plugin muss geladen sein und ein `scm`-Plugin sein (sonst 400 `unknown_scm_plugin`); `repoUrl` muss `https` ohne Zugangsdaten sein (400 `invalid_repo_url`), der Host muss in `permissions.network` des Plugins stehen (400 `repo_host_not_allowed`) und das Plugin muss die Form akzeptieren (`cloneUrl`; für GitHub nur `https://github.com/<owner>/<repo>`).

**Ticket-Annahme** (`Intake` in `src/intake.ts`, `TrackerRegistry`; Aufbau wie `PullRequests`):

- **Plugin:** `TrackerRegistry.get(name)` holt das Tracker-Plugin über den Plugin-Host (nur Erweiterungspunkt `tracker`); `POST/PATCH /api/projects` prüft es (400 `unknown_tracker_plugin`). Das SDK bleibt unverändert; die Abfrage läuft nur über `TrackerProvider`. `PATCH` mit `trackerPlugin: null` entfernt das Plugin (die Storage-Schicht ignoriert `undefined`, speichert `null` aber als leer).
- **Abfrage:** `main.ts` startet den Zeitplan (`QUINE_INTAKE_POLL_MS`; `startQuine` allein nicht); `pollOnce()` fasst gleichzeitige Aufrufe zusammen. Je Projekt mit `trackerPlugin` gilt `listIssues({ project, label: intakeLabel, since })`. Das Tracker-Projekt `owner/name` leitet `trackerProjectFromRepoUrl` aus `repoUrl` ab (`https://<host>/<owner>/<name>[.git]`; `Project` hat dafür kein Feld und das SDK darf nicht geändert werden); sonst Fehler. Ein Fehler bei einem Projekt (403, Netz, Plugin nicht geladen oder falscher Erweiterungspunkt) geht als `server.error` (`source: "intake"`) raus und hält die anderen nicht auf.
- **Genau eine Aufgabe je Issue:** Prüfung (Aufgaben des Projekts mit `source.kind = "tracker"` und gleicher `externalId`) und Anlegen laufen in derselben Transaktion; die Anlege-Logik (Insert, `task.created`, `triage`, `triaged`) ist `TaskService.createTaskFrom`, gemeinsam mit dem Chat. Titel: erste Zeile (höchstens `MAX_TITLE`), der Rest geht vor die Beschreibung. Der Text des Issues ist auf 20 000 Zeichen begrenzt und endet dann mit „[gekürzt, vollständiger Text im Issue]“. Aufgaben aus dem Tracker brauchen immer die Plan-Freigabe (siehe Workflow).
- **`intake.json`** im Datenordner (atomar über temporäre Datei und `rename`; nur der Server schreibt, mehrere Server auf einem Datenordner sind nicht abgesichert): `since` je Projekt, die Warteschlange der Rückmeldungen und die Schlüssel schon gemeldeter Links und Kommentare. **`since`-Regel:** Es wird erst nach einer vollständig erfolgreichen Abfrage samt Anlegen aller Issues gesetzt, und zwar auf den Zeitpunkt *vor* dem Aufruf von `listIssues`; so geht bei Zeitversatz nichts verloren, Doppelte fängt die `externalId`-Prüfung ab. Bei einem Fehler bleibt `since` stehen. Fehlende oder beschädigte Datei: Start ohne `since` (alle Issues mit dem Label), bei beschädigter Datei mit Warnung im Log.
- **Rückmeldung:** `Intake` hört auf `task.status` (Ereignisse kommen erst nach dem Commit, Aufrufe laufen nie in einer Transaktion). Bei Aufgaben mit Quelle `tracker` in einem Projekt mit Tracker: `setStatus(externalId, status)`; bei `in-review` mit PR des jüngsten Laufs einmal `link(externalId, prUrl, pullRequestTitle(titel))`; bei `awaiting-approval` (und `approved` in der Stufe „Vorschlag“) einmal je Plan `comment(externalId, "Freigabe nötig: <QUINE_WEB_PUBLIC_URL>/tasks/<id>")`.
- **Warteschlange:** Jede Rückmeldung wandert zuerst nach `intake.json` und wird dann gesendet; scheitert der Aufruf, bleibt der Eintrag liegen, der Fehler geht als `server.error` raus, und jeder Abfragedurchlauf versucht es erneut. Je Aufgabe bleibt nur der jüngste `setStatus`; ein schon gemeldeter Link oder Kommentar kommt auch nach einem Neustart nicht noch einmal. Nicht abgedeckt: Stürzt der Server nach dem Commit, aber vor dem Eintrag in die Warteschlange ab, geht diese eine Meldung verloren (ein Abgleich des Status ist nicht Teil von Phase 1).
- **Hinweis zum GitHub-Plugin:** `setStatus` setzt Labels `quine:<status>`; das Label `quine` (Standard von `intakeLabel`) ist davon verschieden. Kommentare und Label-Wechsel verändern `updatedAt` des Issues, daher kommt es bei der nächsten Abfrage erneut; die `externalId`-Prüfung fängt das ab.

## apps/web

Next.js 16 (App Router, Turbopack), TypeScript strict, Tailwind 4, shadcn/ui (Komponenten im Stil von shadcn unter `src/components/ui`, Auswahlfelder mit dem Element des Browsers). Oberfläche auf Deutsch; Status immer als Text, nie nur als Farbe. `pnpm --filter @quine/web build`, dann `pnpm --filter @quine/web start` (`QUINE_WEB_PORT`, Standard 3000, `QUINE_WEB_HOST`, Standard 127.0.0.1).

- **Zugriff auf den Server nur aus dem Next.js-Server** (`src/lib/server-client.ts`, `server-only`): `QUINE_SERVER_URL` (Standard `http://127.0.0.1:3001`) und das optionale `QUINE_UI_TOKEN` bleiben dort. Seiten sind Server-Komponenten, Änderungen laufen als Server-Aktionen (`src/app/actions.ts`), die Meldungen des Servers (z. B. die Prüfung der Repo-Adresse) im Klartext zurückgeben. Fehlermeldungen enthalten nie das Token. Der Browser bekommt nur: `POST /api/ticket` (ein einmaliges WebSocket-Ticket und die Adresse des WebSockets; `QUINE_SERVER_PUBLIC_URL` überschreibt sie, wenn der Browser den Server unter anderer Adresse erreicht) und `GET /api/runs/:id/events` (Verlauf). `QUINE_WEB_ORIGIN` des Servers muss die Adresse der Web-UI nennen.
- **Anmeldung** (Entscheidung 0014, Punkt 2): Mit `QUINE_WEB_PASSWORD` kommt nur durch, wer das Sitzungs-Cookie hat (`src/proxy.ts`: Seiten, Server-Aktionen und `/api/*`; `/login` ausgenommen). Das Cookie ist `HttpOnly`, `SameSite=Strict`, 7 Tage gültig und trägt Ablaufzeit plus HMAC über das Passwort (ein neues Passwort macht alle Sitzungen ungültig); falsche Eingaben werden zunehmend verzögert. Ohne Passwort ist die UI offen, aber nur auf `127.0.0.1`: Mit `QUINE_WEB_HOST` außerhalb davon und ohne Passwort startet sie nicht (`scripts/run.mjs`, und zur Sicherheit antwortet `proxy.ts` mit 503). Mit HTTPS (Reverse-Proxy) setzt sie das Cookie als `Secure`. Eine Benutzerverwaltung ist das nicht.
- **Zeit und Reihenfolge im Live-Log:** Verlauf und WebSocket tragen `seq` und `at` vom Server; `mergeHistory` entfernt, was schon im Verlauf steht (je Lauf über `seq`), sortiert nach Zeit und `seq`, die Anzeige zeigt `HH:MM:SS`. Ältere Server ohne `seq` führen über gleiche Ereignisse am Rand zusammen.
- **Live:** Ein WebSocket für die ganze Seite (`EventsProvider`, holt Ticket, verbindet direkt mit dem Server, verbindet mit wachsendem Abstand neu). `LiveRefresh` lädt Board und Aufgabe bei `task.status`/`plan.ready` neu; `ServerErrorBanner` zeigt `server.error` als Hinweis und sagt, wenn die Live-Verbindung fehlt.
- **Seiten:** *Board* (`/`: Spalten nach `TaskStatus`, blockierte Aufgaben markiert, PR-Link), *Aufgabe senden* (`/chat`), *Projekte* (`/projects`: Liste, anlegen, bearbeiten; Auswahl „Ticketsystem“ aus den geladenen `tracker`-Plugins, leer = keines, und „Label für Tickets“, Standard `quine`), *Aufgabe* (`/tasks/:id`: Pläne mit Freigeben/Ablehnen samt Kommentar, Start in der Stufe „Vorschlag“, Abbrechen, Erneut versuchen, Änderungen anfordern, Live-Log aus Verlauf und WebSocket, geänderte Dateien je Lauf ohne Doppelte, Link zum PR), *Plugins* (`/plugins`: Liste mit Ladefehlern, Formular aus dem `configSchema`, Secrets nur als „gesetzt/nicht gesetzt“). Eine eigene Diff-Ansicht gibt es in Phase 1 nicht: Der Pull Request zeigt den Diff.
- **Logik mit Tests** (`src/lib`, vitest): `groupBoard` (Spalten, Sortierung, Blockiert), `summarizeFileChanges` (Doppelte zusammenfassen, `.quine/` ausblenden), `config-form` (Formular und Prüfung aus dem Schema), `mergeHistory` (Verlauf und WebSocket ohne Doppelte), `server-client` (Token nur im Header).
- **Smoke-Test** (`e2e/`, Playwright): echter Server (Port 3101) mit Worker, Fake-Agent, Fake-Sandbox, Fake-SCM und lokalem Git-Remote; die Web-UI läuft aus dem Build (Port 3100). Projekt anlegen (inklusive abgelehnter Adresse), Aufgabe senden, Plan freigeben, Live-Log sehen, Aufgabe wird `in-review`, Datei nur einmal, Verlauf nach Neuladen, UI-Token nie im Seitentext. `pnpm test` führt ihn nicht aus; er hat in der CI einen eigenen Job mit installierten Browsern (`pnpm --filter @quine/web test:e2e`).

## apps/cli

`pnpm quine` (Wurzel-`package.json` → `scripts/quine.mjs` → `apps/cli/dist/main.js`, aus dem Build) mit drei Befehlen:

- **`pnpm quine`** startet Server, Worker und Web-UI als drei Prozesse (`Supervisor`) mit gemeinsamer Ausgabe, jede Zeile mit farbiger Kennzeichnung `[server]`, `[worker]`, `[web]` (Farben nur im Terminal, nicht mit `NO_COLOR`). Vorher prüft er nur das Nötigste (Build vorhanden, `QUINE_WORKER_TOKEN` gesetzt, Web-UI-Passwort bei nicht lokaler Adresse); alles Weitere ist `doctor`. Der Worker startet, sobald der Server auf `/health` antwortet. Alle bekommen denselben Datenordner (`QUINE_DATA_DIR`, Standard `data/` im Hauptverzeichnis) und dieselbe `.env`; Secrets gehen nur an die, die sie brauchen (Server ohne Claude-Token, Web-UI ohne Secrets außer `QUINE_UI_TOKEN` und `QUINE_WEB_PASSWORD`). `QUINE_WEB_ORIGIN` des Servers wird, wenn nicht gesetzt, aus dem Port der Web-UI gebildet. **Beenden:** Strg+C erreicht alle Prozesse über die Konsole (auch unter Windows); sie räumen selbst auf, der Starter wartet bis zu 45 s und erzwingt es danach. Stirbt ein Dienst unerwartet, werden die anderen gestoppt (Exitcode 1; unter Linux/macOS mit SIGINT, unter Windows nach kurzer Frist hart, der Worker räumt Sandboxes dann beim nächsten Start auf).
- **`pnpm quine doctor [--fix] [--repo owner/name]`**: Node ≥ 22, pnpm, Git ≥ 2.31, Docker erreichbar, Sandbox-Image vorhanden (sonst Hinweis, dass es beim ersten Lauf gebaut wird) und `claude --version` im Image gleich `imageVersion`, Datenordner beschreibbar, Secrets (nur gesetzt/nicht gesetzt), Web-UI-Zugang, GitHub-Token hat Zugriff auf die Repos der Projekte (vom laufenden Server) und `--repo`, Ports frei, Build aktuell (kein `dist/` und kein `.next/BUILD_ID` älter als die Quellen; Entscheidung 0005, Hinweis `dist/`). Je Punkt `ok`, `Hinweis` oder `FEHLER` mit „→ was zu tun ist“; Exitcode 1 bei Fehlern. `--fix` legt den Datenordner an und erzeugt `QUINE_WORKER_TOKEN` in der `.env` (zufällig, nie ausgegeben).
- **`pnpm quine acceptance --repo owner/name [--merge]`** (auch `pnpm e2e:phase1`, `scripts/e2e-phase1.ts`): Abnahme von Phase 1 gegen eine laufende Instanz und ein Test-Repo, Ablauf und Bericht in `docs/phase-1-abnahme.md`.

Tests: Versionsvergleiche, jede Prüfung des Doctors mit gespielten Programmen und Antworten, Fenster der Build-Prüfung mit Dateizeiten, Starter mit echten Kindprozessen (Kennzeichnung, unerwartetes Ende, Beenden, harte Frist), Umgebung der drei Dienste (keine Secrets in der Web-UI), Ablauf der Abnahme gegen gespielten Server und GitHub.

## apps/worker

Läuft dort, wo die Agent-CLIs angemeldet sind. **Kein Datenbankzugang**: nur die Worker-API des Servers (`QUINE_SERVER_URL`, `QUINE_WORKER_TOKEN`). Lädt nur das Agent-, das Sandbox- und das SCM-Plugin (`QUINE_AGENT_PLUGIN`, `QUINE_SANDBOX_PLUGIN`, `QUINE_SCM_PLUGIN`, Standard `@quine/plugin-scm-github`); alle anderen Plugins bleiben ungeladen. Das SCM-Plugin muss das des Projekts sein (`project.scmPlugin`), sonst schlägt der Job gleich fehl. Plugin-Konfiguration: `<QUINE_DATA_DIR>/worker-plugins.json`, Secrets: `<QUINE_DATA_DIR>/.env`.

**Schleife** (`Worker`, `QUINE_WORKER_CONCURRENCY` Jobs gleichzeitig): `claim` (204: kurz warten; Server weg: wachsende Wartezeit; 401/403: Worker beendet sich mit Meldung) → `JobRun`: Sandbox anlegen (Repo = `ScmProvider.cloneUrl(project.repoUrl)`, `gitEnv` = `ScmProvider.gitAuth(project.repoUrl).env` für den Klon auf dem Host, Branch `quine/<taskId>`, `networkAllow` aus `PluginHost.permissionsOf(<agent-plugin>)` plus `QUINE_NETWORK_EXTRA`) → `adapter.run` → Ereignisse ohne Verzögerung, in Reihenfolge an `POST /worker/runs/:id/events` (Header `X-Quine-Job-Id`, `X-Quine-Lock-Token`) → `complete` oder `fail` → Sandbox `destroy`, auch bei Fehlern, Abbruch und Beenden.

- **Planung:** Der Agent schreibt den Plan als JSON nach `/workspace/.quine/plan.json`; der Worker liest ihn über `ws.exec`, prüft ihn und schickt ihn als `result.plan` mit `complete`. Fehlt oder taugt er nicht: `fail`.
- **Umsetzung:** Der Agent committet und pusht nicht. Nach erfolgreichem Lauf wertet der Worker `git status --porcelain -z` im Klon aus und meldet jede geänderte Datei als `file_change` (Entscheidung 0009, Punkt 6). Git-Befehle des Workers laufen immer mit `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (Entscheidung 0007, Punkt 6). Hat der Build keine Datei geändert (Dateien unter `.quine/` zählen nicht), schlägt der Lauf mit „Der Build hat keine Dateien geändert“ fehl (Entscheidung 0010, Punkt 8). Schlägt `git status` selbst fehl, gilt der Lauf trotzdem als erfolgreich.
- **Commit und Push** (`commitAndPush`, Entscheidung 0011, Punkt 2): Nach einem erfolgreichen `build` committet und pusht der Worker auf dem **Host** im Klon der Sandbox (`Workspace.hostPath`; nennt das Sandbox-Plugin ihn nicht, schlägt der Lauf mit einer klaren Meldung fehl, der Worker rechnet keinen Pfad aus `workDir` aus). `.quine/` kommt vorher in `.git/info/exclude` (nur in echte Ordner, nie über Verknüpfungen); `git add -A`; ohne Änderungen: Fehler „Der Build hat keine Dateien geändert“; Commit mit Autor und Committer aus `QUINE_GIT_AUTHOR_NAME`/`QUINE_GIT_AUTHOR_EMAIL` (Standard `Quine`/`quine@localhost`), Nachricht `<Titel>` + Leerzeile + `Quine-Task: <taskId>`; Push nur `HEAD:refs/heads/quine/<taskId>` zur URL von `cloneUrl` (nicht zu `origin`), nie `--all`, Tags oder `--force`. Ergebnis an den Server: `result.push = { branch, commit }`. Scheitert ein Schritt, schlägt der Lauf mit der **ersten Zeile** der Git-Meldung fehl, ohne Zugangsdaten.
  - Der Klon ist nicht vertrauenswürdig (der Agent hat ihn im Container beschrieben): Jeder Git-Befehl hat `-c core.hooksPath=/dev/null -c core.fsmonitor=false` und eine eigene knappe Umgebung (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` leer, `GIT_TERMINAL_PROMPT=0`, keine Secrets des Workers). Vor dem Commit prüft der Worker die Konfiguration des Klons: Nur das, was `git clone` schreibt (`core.*` aus einer festen Liste, `remote.origin.url|fetch`, `branch.*`), ist erlaubt; alles andere (`url.*.insteadOf`, `credential.*`, `core.sshCommand`, `include.*` …) bricht ab, damit der Agent die Zugangsdaten nicht umleiten kann.
  - Zugangsdaten kommen aus `ScmProvider.gitAuth` und gelten nur als Umgebung der Git-Prozesse, die sie brauchen (Klon der Sandbox auf dem Host, der eine Push-Prozess): nie in Argumenten, nie in `.git/config`, nie in einer URL, nie im Container, nie beim Agenten.
- **Abbruch:** `cancel: true` oder 409 auf Ereignisse, 409 auf den Herzschlag: `adapter.cancel(runId)`, kein `complete`/`fail`, Sandbox weg.
- **Herzschlag:** `POST /worker/jobs/:id/heartbeat` spätestens nach 40 % der Sperrdauer ohne andere Verlängerung (Ereignisse verlängern die Sperre ebenfalls).
- **Limit:** `usage` mit `limitHit` wird zuerst gesendet; für den alten Job folgt weder `fail` noch `complete` (der Server hat ihn schon geschlossen und einen neuen mit `runAfter` eingereiht).
- **Beenden:** Laufende Jobs werden abgebrochen und als „Worker wurde beendet“ gemeldet (der Server stellt sie neu ein).
- **Start** (`prepareWorker`): `detect()` des Agenten; verwaiste Sandboxes über `list()` + `destroy()` entfernen (ein Worker je Docker-Rechner; `QUINE_CLEANUP_ORPHANS=0` schaltet das ab); mit einer kurzlebigen Sandbox `claude --version` gegen `imageVersion` des Agent-Plugins prüfen, bei Abweichung startet der Worker nicht (Entscheidung 0009, Punkt 5). Dafür bekommt die Sandbox `localRepoRoots: [<dataDir>/probe]`. Dieselbe Prüf-Sandbox prüft auch das Arbeitsverzeichnis (`checkWorkDirVisible`): Liefert das Sandbox-Plugin `hostPath`, legt der Worker dort eine Datei mit Zufallsnamen und -inhalt an und sucht sie im Container mit `test -f <path>/<datei>`; fehlt sie, bricht der Start mit klarer Meldung ab (Pfad im Container ≠ Pfad auf dem Host, Entscheidung 0017). Die Datei wird immer entfernt. Die Prüfung hängt an der Image-Probe (`QUINE_CHECK_IMAGE_VERSION`).
- **Arbeitsverzeichnis:** `QUINE_WORK_DIR` setzt den Arbeitsordner der Sandbox-Klone (`workDir` des Sandbox-Plugins); Standard unverändert `<QUINE_DATA_DIR>/sandboxes`.
- **Tests:** Ende-zu-Ende mit Fake-Agent, Fake-Sandbox (legt echte lokale Klone an) und Fake-SCM gegen einen echten Test-Server und ein echtes lokales Git-Remote (bare repo).
- **Echter Lauf:** `pnpm --filter @quine/worker try-pr -- --repo owner/name [--cleanup]` pusht einen Branch `quine/try-<zeit>` mit einer Datei in ein GitHub-Test-Repo und öffnet einen PR (Ergebnis in `plugins/scm-github/VERIFIED.md`).

## Betrieb

Docker Compose (`deploy/`, Entscheidung 0017, Punkt 1; Anleitung `docs/betrieb.md`). Ein Image (`deploy/Dockerfile`, Node 24, mehrstufig, Laufzeit ohne Dev-Abhängigkeiten, Benutzer `node` UID 1000) für drei Dienste, gewählt per `command`:

- **server** (`QUINE_HOST=0.0.0.0`, `QUINE_DATA_DIR=/data`): einziger Dienst mit dem Volume `quine-data` (SQLite-Datenbank). `QUINE_WORKER_TOKEN` und `QUINE_UI_TOKEN` sind Pflicht (Compose bricht sonst ab). Veröffentlicht nur den Port 3001 (`QUINE_SERVER_PORT`) für den WebSocket `/events`, den der Browser über `QUINE_SERVER_PUBLIC_URL` erreicht; die API ist über das Compose-Netz erreichbar.
- **web** (Port 3000, `QUINE_SERVER_URL=http://server:3001`): kein Datenvolume; Passwort `QUINE_WEB_PASSWORD` ist Pflicht.
- **worker**: eigenes Volume `quine-worker-data` (`QUINE_DATA_DIR=/worker-data`, ohne Datenbank), `worker-plugins.json` als Bind-Mount, `/var/run/docker.sock` (praktisch root auf dem Host) mit `group_add: DOCKER_GID`. Das Arbeitsverzeichnis (`QUINE_WORK_DIR`, Standard `/srv/quine/work`) ist **unter demselben Pfad** wie auf dem Host eingehängt, weil die Sandbox den Klon mit `docker run -v <hostPath>:…` einhängt. Der Worker prüft das beim Start (siehe apps/worker, Start).
- Secrets nur in `deploy/.env` (nicht im Repo, Vorlage `.env.example` ohne Werte). Mit Reverse-Proxy (ein Host, `/events` an den Server) entfällt der veröffentlichte Port des Servers.
- CI: Job `deploy` prüft `docker compose config` und baut das Image; ein echter Start wird von Hand in `deploy/VERIFIED.md` belegt.

## Agent-Anbindung

- Claude Code: `claude -p "<prompt>" --output-format stream-json` mit MCP-Konfiguration der Factory; Freigabe-Werkzeug als Berechtigungsabfrage. Genaue Flags vor der Umsetzung mit `claude --help` der installierten Version prüfen.
- Weitere Agents ab Phase 3 über ACP oder eigene Adapter. Ein Agent gilt erst als unterstützt, wenn ein echter Lauf dokumentiert ist.
- Abo-Limits: Adapter meldet `usage.limitHit`; Scheduler pausiert oder weicht aus.

## Datenhaltung

SQLite im WAL-Modus über Drizzle. Portables SQL: UUIDs als Text, Zeitstempel als ISO-Text, JSON nur zum Ablegen. Wechsel zu Postgres = neues Storage-Plugin mit eigenem Schema plus Datenexport. Der Pull Request eines Laufs steht als JSON in `runs.pull_request` (Migration 0002).

## Sicherheit

- Container je Lauf, Netzwerk nur zu erlaubten Hosts (Anbieter-API, Repo-Hoster, Paket-Registries).
- CLI-Anmeldeordner nur lesend eingehängt.
- Tokens mit minimalen Rechten, als Secrets, nie in Logs. `GITHUB_TOKEN` (fein granuliert: Contents und Pull requests je „Read and write“, nur die nötigen Repos) liegt in `QUINE_DATA_DIR/.env` von Server und Worker und gelangt nie in die Sandbox; Git bekommt ihn nur als Umgebung des Push-Prozesses.
- Repo-URLs von Projekten werden beim Anlegen gegen die Netzwerk-Hosts des SCM-Plugins geprüft (Entscheidung 0011, Punkt 4).
- Aktionen außerhalb des Worktrees, Veröffentlichen und Systemänderungen fragen immer nach.
