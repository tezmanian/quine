# @quine/plugin-agent-gemini

Agent-Plugin für die **Gemini CLI** (`gemini --output-format stream-json`), der dritte Agent neben Claude Code und Codex (Entscheidung 0046, Baustein A). Der Agent eines Projekts wird über das Agentenmodell gewählt (`plugin: gemini`). Einstellungen, Eintrag in der Agentenauswahl (Baustein B), das Sandbox-Image mit `gemini` und die Betreiber-Doku (Baustein C) folgen separat.

`gemini` läuft **in der Sandbox** (`ws.spawn`), nie auf dem Rechner des Workers. **Wichtig:** Die CLI war beim Bau weder installiert noch nutzbar; Ausgabeformat und Anmeldung beruhen auf Dokumentation und sind **nicht belegt** (`VERIFIED.md`).

## Anmeldung (Entscheidung 0046, Abschnitt 2)

1. **Bevorzugt Google-Konto:** Secret `GEMINI_OAUTH_CREDS_JSON` = Inhalt von `~/.gemini/oauth_creds.json` nach der Anmeldung der CLI auf dem Rechner des Betreibers (einzeilig, z. B. in `QUINE_DATA_DIR/.env`). Der Adapter legt je Lauf ein frisches Home auf tmpfs an (`mktemp -d /tmp/quine-gemini-XXXXXX`), schreibt `.gemini/oauth_creds.json` und `.gemini/settings.json` (Anmeldeart `oauth-personal`) **per stdin** (Datei 600, nie auf der Befehlszeile oder in der Umgebung) und löscht das Verzeichnis nach dem Lauf, auch bei Abbruch und Fehler.
2. **Sonst API-Schlüssel:** Secret `GEMINI_API_KEY`, nur als Umgebungsvariable des Prozesses (`spawn.env`, wird nie geloggt), nie auf der Befehlszeile oder in Dateien.

Sind beide gesetzt, gilt das Konto. Rotiert die CLI das Token in der Sandbox, bleibt die Kopie im Secret unverändert (wie bei Codex); siehe `VERIFIED.md`.

## Netz, Rechte, Isolation

Manifest: `generativelanguage.googleapis.com`, `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com` (Annahme, nicht belegt), `spawn: [gemini]`, Secrets `GEMINI_API_KEY` und `GEMINI_OAUTH_CREDS_JSON`. Der Adapter startet `gemini` mit `--yolo` (alle Werkzeuge ohne Rückfrage): nur vertretbar, weil die Quine-Sandbox (Container, Egress-Allowlist, nur der eigene Klon) die Isolation ist. Prompt über stdin; `-p` trägt nur eine feste englische Anweisung.

## Grenzen

- Keine Skills, keine Subagents, kein `effort` (Hinweis im Live-Log).
- MCP: nur stdio-Server, über `mcpServers` in der `settings.json` des tmp-Homes. HTTP-Server und die Werkzeugauswahl `@read` werden nicht übergeben (`mcpHttp: false`).
- Keine Freigabeanfragen (`approval_request` kommt nie vor).
- Kosten: nur Tokens (`usage.tokens`, Aufschlüsselung nach Modell, wenn die CLI sie liefert); **kein** `costUsd`.
- Kontingent erschöpft (`RESOURCE_EXHAUSTED`/„Quota exceeded“) → `usage.limitHit`.
- Modelle: kleine feste Liste (`SUGGESTED_MODELS`: `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`) plus Freitext; kein Abruf zur Laufzeit.

## Konfiguration

`imageVersion` (Standard 0.20.0, **Annahme**), `timeoutMs` (harte Obergrenze, Standard 4 h).

## Laden im Worker

Der Worker lädt das Plugin, sobald **mindestens eines** der beiden Secrets (`GEMINI_OAUTH_CREDS_JSON`, `GEMINI_API_KEY`) gesetzt ist; jeder Weg trägt allein, mit beiden gilt das Konto. Ohne beide wird es nicht geladen.
