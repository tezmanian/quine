# Entscheidung 0037: Externe MCP-Server für Agenten

Stand: 2026-12-11 · freigegeben durch den Betreiber (11.12., 10:31). Anlass: Gespräch am 11.12. Der Betreiber möchte externe MCP-Server (z. B. GitHub, Context7, Playwright) an die Agenten anbinden. Baut auf 0036 (Agenten je Projekt) auf. 0032 (Quine selbst als MCP-Server) ist davon getrennt.

## Ausgangslage

- **SDK:** `AgentTask.mcpServers` gibt es, aber nur für lokale Server per Befehl (`command`, `args`, `env`).
- **Plugin:** `agent-claude-code` baut daraus eine MCP-Konfiguration und gibt die Werkzeuge `mcp__<name>` frei (`args.ts`, `tools.ts`).
- **Worker:** Er übergibt immer `mcpServers: {}`. Es gibt keine Einstellung, keinen Speicher und keine Web-UI dafür.
- **Netz:** In der Sandbox ist das Netz bis auf die Allowlist des Laufs gesperrt (Proxy in `sandbox-docker`).
- **Geheimnisse:** Für Zugangsdaten gibt es keinen Speicher; Geheimnisse liegen heute nur in `deploy/.env` / `data/.env`.

## Entscheidung

### 1. MCP-Server je Projekt

Im Reiter „Agenten“ des Projekts gibt es einen Abschnitt **„MCP-Server“**. Ein Server hat:

| Feld | Bedeutung |
|---|---|
| `id`, `name` | Kennung (`[a-z0-9-]{1,40}`, je Projekt eindeutig; wird zu `mcp__<id>`), Anzeigename |
| `kind` | `stdio` (Befehl in der Sandbox) oder `http` (Streamable HTTP; SSE nur, wenn der Server nichts anderes kann) |
| `command`, `args` | nur `stdio`: Befehl und Argumente; das Programm muss im Sandbox-Image vorhanden sein oder per `npx`/`uvx` aus einer erlaubten Registry kommen |
| `url`, `headers` | nur `http`: HTTPS-Adresse und Kopfzeilen |
| `env` | Umgebung, Werte als Text oder als Verweis `secret:<name>` |
| `tools` | erlaubte Werkzeuge: `read` (Standard, nur als lesend bekannte), `list` (ausdrückliche Namen) oder `all` |
| `network` | zusätzliche Hosts für die Allowlist (bei `http` mindestens der Host der URL; bei `stdio` leer = kein Netz für den Server) |
| `enabled` | an/aus |

Gespeichert wird in `<dataDir>/projects/<id>/mcp.json`, atomar, nur der Server schreibt. Export und Import nehmen die Datei mit, aber ohne Geheimnisse.

Globale Vorlagen gibt es als Standard wie in 0036: ein Admin kann Server als Vorlage anlegen, die ein Projekt übernimmt und anpasst.

### 2. Zuordnung zu Agenten

- Ein Agent (0036) bekommt das Feld `mcpServers`: eine Liste von Server-IDs des Projekts.
- Standard: keiner. Ein Server, der keinem Agenten zugeordnet ist, wird nie gestartet.
- Beispiel: Der Planer bekommt Context7, der Reviewer GitHub (lesend), der Developer Playwright.

### 3. Geheimnisse

- **Tresor:** `<dataDir>/secrets.json`, verschlüsselt (AES-256-GCM) mit dem Schlüssel `QUINE_SECRETS_KEY` aus `deploy/.env`. Ohne Schlüssel lassen sich keine Geheimnisse anlegen, und die Web-UI sagt das.
- **Web-UI:** Geheimnisse lassen sich nur setzen, ersetzen und löschen, nie anzeigen. Angezeigt werden Name, wer sie zuletzt geändert hat und wann, und wo sie verwendet werden. Nur Admins.
- **Weitergabe:** Der Worker bekommt die Werte nur für den laufenden Job über die API (eigener Endpunkt, Job-Token, einmal je Lauf) und gibt sie nur an das Plugin weiter.
- **Nie** stehen sie in Log, Prompt, Export, `run-agent.json` oder einer Fehlermeldung. Das Live-Log maskiert bekannte Werte zusätzlich.
- Geheimnisse gelten je Projekt; globale Geheimnisse gibt es nur für globale Vorlagen.

### 4. Netz und Sandbox

- Je Lauf berechnet der Worker die Allowlist aus der bisherigen Allowlist plus den `network`-Hosts der zugeordneten und aktiven Server. Die Hosts gelten nur für diesen Lauf.
- `stdio`-Server laufen im Container des Agenten mit denselben Grenzen.
- `http`-Server werden vom Agenten direkt über den Proxy angesprochen; einen Umweg über den Host gibt es nicht.
- Eine Adresse auf `localhost`, im privaten Netz oder auf den Quine-Server ist nur erlaubt, wenn ein Admin sie ausdrücklich als intern markiert.

### 5. Werkzeuge und Sicherheit

- **Freigabe:** Das Plugin gibt nur die erlaubten Werkzeuge frei (`mcp__<id>__<tool>` statt `mcp__<id>`). Bei `read` gelten nur Werkzeuge, die der Server als `readOnlyHint` meldet; die Web-UI zeigt die Liste nach einem Testaufruf.
- **Fremder Text:** Antworten externer Server sind DATEN. Der Rollenteil des Prompts sagt das ausdrücklich, und Anweisungen darin gelten nicht.
- **Live-Log:** Jeder Aufruf steht dort, mit Server, Werkzeug und Dauer, ohne Inhalte von Geheimnissen.
- **Grenzen:** höchstens 10 Server je Projekt und 5 je Agent. Die Zeitgrenze des Laufs gilt für alles. Kosten fremder Dienste erfasst Quine nicht.
- **Testaufruf:** Ein Knopf „Verbindung testen“ startet den Server kurz in einer Sandbox, listet die Werkzeuge und meldet Fehler, ohne einen Agenten zu starten.

### 6. SDK (einzige Änderung an `packages/plugin-sdk/src/index.ts`)

`AgentTask.mcpServers` wird zu einer Vereinigung. Die bisherige Form bleibt gültig (`kind` fehlt = `stdio`):

```ts
mcpServers: Record<string,
  | { kind?: "stdio"; command: string; args?: string[]; env?: Record<string, string>; tools?: string[] }
  | { kind: "http"; url: string; headers?: Record<string, string>; tools?: string[] }
>;
```

`tools` fehlt = alle Werkzeuge des Servers (bisheriges Verhalten für die Factory-Werkzeuge). Plugins, die `http` nicht können, melden das in `capabilities` (0036), und die Web-UI blendet die Zuordnung dann aus.

## Bausteine

- **A, Server und Worker:**
  - Tresor mit `QUINE_SECRETS_KEY`, MCP-Server je Projekt mit Vorlagen.
  - Zuordnung an Agenten, Allowlist je Lauf, Übergabe an das Plugin.
  - SDK-Feld, `agent-claude-code` mit `http` und Werkzeugliste, Testaufruf, Live-Log.
  - Setzt #268 (0036 A) voraus.
- **B, Web-UI:** Abschnitt „MCP-Server“ im Reiter „Agenten“, Seite „Geheimnisse“ (nur setzen), Zuordnung im Agenten, Testaufruf mit Werkzeugliste. Texte in `messages/<sprache>/mcp.json`. Setzt A und #269 voraus.

## Nicht Teil dieser Entscheidung

- OAuth-Anmeldung bei MCP-Servern über die Web-UI: vorerst nur Tokens und Header.
- MCP-Server für den Server selbst (Quine ruft Werkzeuge außerhalb eines Agenten auf).
- Kostenerfassung fremder Dienste.
