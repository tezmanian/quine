# VERIFIED: Gemini CLI

Stand 2026-12-16 (Bau von Baustein A der Entscheidung 0046). **Nichts davon ist an der echten CLI belegt.**

## Belegt (in dieser Umgebung geprüft)

- `gemini` ist in der Sandbox des Entwicklers **nicht installiert** (`gemini --version` → „command not found“) und es gibt weder Netz noch Anmeldung. Damit sind weder `--version`, `--help` noch ein Login-Status belegt, und es gibt **keine Aufnahme** eines Streams.
- Belegt ist nur das Verhalten des Adapters gegen eine gefälschte Sandbox (vitest): Argumente, Home auf tmpfs, Anmeldung nur über stdin bzw. Umgebung, Aufräumen, Abbruch, Zeitlimit, Schwärzen von Tokens.

## Annahmen (nur nach Dokumentation, nicht aufgezeichnet)

- Aufruf: `gemini --output-format stream-json --yolo [-m <Modell>] -p "<Anweisung>"`; der Prompt kommt über stdin und wird an `-p` angehängt (nicht ausprobiert, ob `-p` mit stdin so zusammenwirkt; Rückfall: Prompt als Wert von `-p`, aber dann auf der Befehlszeile).
- Stream-Ereignisse (JSONL): `init` (`session_id`, `model`), `message` (`role`, `content`, `delta`), `tool_use` (`tool_name`, `tool_id`, `parameters`), `tool_result` (`tool_id`, `status`, `output`), `error` (`severity`, `message`), `result` (`status`, `error`, `stats.{total_tokens,input_tokens,output_tokens,cached}`). Werkzeuge, die Dateien schreiben: `write_file`, `replace` (Parameter `file_path`). Alle Fixtures sind **nachgebaut** (`test/fixtures/README.md`).
- Kontingent: Wortlaut „Quota exceeded“ / `RESOURCE_EXHAUSTED` ist geraten; `resetsAt` wird nicht gelesen.
- Home und Konfiguration: die CLI liest `~/.gemini/oauth_creds.json` und `~/.gemini/settings.json`, `HOME` bzw. `GEMINI_CLI_HOME` verlegt sie; `security.auth.selectedType` (`oauth-personal`, `gemini-api-key`) wählt die Anmeldeart; `mcpServers` (stdio: `command`, `args`, `env`, `includeTools`) ist die MCP-Konfiguration. Die Schlüsselnamen der `settings.json` ändern sich zwischen Versionen; falsche Namen werden von der CLI vermutlich ignoriert.
- `imageVersion` 0.20.0 ist ein Platzhalter für die Version im künftigen Image.
- Netz: `generativelanguage.googleapis.com` (API-Schlüssel), `cloudcode-pa.googleapis.com` und `oauth2.googleapis.com` (Konto-Anmeldung). Weitere Hosts (Telemetrie, Update-Prüfung, `accounts.google.com`) sind nicht belegt.

## Gewählter Anmeldeweg (Entscheidung 0046, offener Punkt 1)

Wie in der Entscheidung beschlossen: **bevorzugt** die zwischengespeicherten Konto-Anmeldedaten (`GEMINI_OAUTH_CREDS_JSON`), **sonst** der API-Schlüssel (`GEMINI_API_KEY`). Ob die Konto-Anmeldung **headless** (ohne Browser, in einer frischen Sandbox, mit Token-Erneuerung) trägt, ist **nicht belegt**; geht sie nicht, ist der API-Schlüssel der Weg. Beide Wege sind im Adapter umgesetzt.

## Kosten und Nutzung (offener Punkt 2)

Es wird nur angezeigt, was die CLI ausgibt (Tokens in `stats`). `costUsd` wird nie gesetzt; bei Konto-Anmeldung gibt es keine Kosten in Währung.

## Modelle (offener Punkt 3)

Feste Liste `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite` (`SUGGESTED_MODELS`, nur Vorschlag für die Oberfläche in Baustein B) plus Freitext; das Manifest prüft nur die Form. Welche Modelle ein Konto oder Schlüssel erlaubt, ist nicht belegt.

## Vom Betreiber nachzuholen

1. `gemini` installieren (Version notieren, `gemini --help` prüfen: `--output-format stream-json`, `--yolo`, `-m`, `-p`, Verhalten bei stdin).
2. Anmelden (Konto) und `~/.gemini/oauth_creds.json` als `GEMINI_OAUTH_CREDS_JSON` ablegen; klären, ob die Anmeldung in einer frischen Sandbox ohne Browser trägt und ob die CLI das Token erneuert (und ob das Original danach noch gilt). Sonst `GEMINI_API_KEY`.
3. `pnpm -r build && pnpm --filter @quine/plugin-agent-gemini try-run --report bericht.md` (Docker, Internet, `gemini` im Sandbox-Image).
4. Ergebnis hier eintragen: echter Stream (als Fixtures aufnehmen, nachgebaute ersetzen), Form von `tool_use`/`tool_result`/`result`, Quota-Wortlaut, Schlüsselnamen der `settings.json`, benötigte Hosts, ob `-p` mit stdin den Prompt wie angenommen übernimmt, MCP über `settings.json`.

## Laden im Worker

Belegt (Test `apps/worker/test/multi-agent.test.ts` mit Fake-Plugin, `plugin.test.ts`): Schlüssel allein, Konto allein und beide laden das Plugin, ohne beide nicht; `detect()` meldet `apikey` bzw. `subscription`.
