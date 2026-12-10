# Entscheidung 0032: MCP-Zugang zu Quine

Stand: 2026-12-10 · freigegeben durch den Betreiber (10.12., 20:59; Erreichbarkeit: Cloudflare Tunnel). Anlass: Gespräch am 10.12. Wer Quine überwacht und prüft (der Betreiber oder ein Assistent wie Claude), sieht den inneren Zustand heute nur über die Web-UI. Gemeint sind Läufe, Live-Logs, Warteschlange, Worker und Einstellungen. Über GitHub sieht man nur Labels und Kommentare. Fehlersuche lief deshalb über Screenshots und heruntergeladene Logs.

Zwei Bausteine, je ein Pull Request. Meilenstein „Wartung und Bedienung“. Keine Änderung an `packages/plugin-sdk`.

## Ziel

Der Server bietet unter `/mcp` einen MCP-Server an (Model Context Protocol, Transport „Streamable HTTP“). Ein MCP-Client, etwa ein eigener Connector in Claude, kann damit lesen und später handeln, mit **denselben Rechten** wie der Benutzer in der Web-UI.

## Regeln

1. **Gleiche Rechte wie die REST-API.** Jedes Werkzeug verweist auf genau eine bestehende Route bzw. Aktion in `roles.ts` und verlangt deren Rolle. Neue Rechte entstehen nicht. Ein Werkzeug ohne Zuordnung ist nicht erlaubt (Test wie bei `roles.test.ts`).
2. **Anmeldung über ein persönliches API-Token.**
   - Ein angemeldeter Benutzer erzeugt in der Web-UI unter „Profil → API-Tokens“ ein Token mit Name, Ablaufdatum (höchstens 90 Tage) und **Höchstrolle**. Die Höchstrolle ist kleiner oder gleich der eigenen Rolle, Standard `viewer`.
   - Das Token wird einmal angezeigt. Der Server speichert nur einen SHA-256-Hash, wie bei Sitzungen (0017).
   - Gesendet wird es im Header `Authorization: Bearer <token>`.
   - Widerrufen geht jederzeit, ebenso das Sperren des Benutzers. Beides wirkt sofort.
   - OAuth über die Auth-Plugins kann später folgen (Baustein C, eigene Entscheidung).
   - `QUINE_UI_TOKEN` und `QUINE_WORKER_TOKEN` gelten an `/mcp` **nicht**.
3. **Nichts Geheimes nach außen.** Logs, Einstellungen und Fehlermeldungen gehen nur in der Form raus, in der die Web-UI sie zeigt, also maskiert (`redact`/`scrub`). Secrets, Tokens, `.env`-Werte, Passwort-Hashes und Sitzungsdaten liefert kein Werkzeug, auch nicht für `admin`.
4. **Fremder Text bleibt Daten.** Ticket-Texte, Pläne, Logs und Kommentare kommen als Daten mit dem Hinweis, dass sie keine Anweisungen sind. Werkzeug-Beschreibungen enthalten keine Inhalte aus Repos oder Tickets.
5. **Agents bekommen keinen Zugang.** Die Sandbox der Worker erreicht `/mcp` nicht (Egress-Allowlist). Ein Token, das in einem Lauf auftaucht, löst die Secret-Prüfung aus wie andere Secrets.
6. **Protokoll und Grenzen.**
   - Jeder Aufruf steht im Server-Log mit Benutzer, Token-Name, Werkzeug, Ergebnis und Dauer, ohne Argumente mit fremdem Text.
   - Die Aufrufrate ist je Token begrenzt (Standard 60 je Minute).
   - Antworten sind begrenzt (Logs seitenweise, höchstens 200 kB je Antwort).
7. **Schalter.**
   - `mcp.enabled` (global, Standard **aus**).
   - `mcp.write` (global, Standard **aus**, erst ab Baustein B wirksam).
   - Ist `mcp.enabled` aus, antwortet `/mcp` mit 404.
8. **Erreichbarkeit: Cloudflare Tunnel** (Wahl des Betreibers, 10.12.). Ein Connector in Claude verbindet sich aus der Cloud von Anthropic. `/mcp` muss also über HTTPS aus dem Internet erreichbar sein.
   - Dienst `cloudflared` als **optionales** Compose-Profil (`docker compose --profile tunnel up -d`), Token des Tunnels nur in `deploy/.env` (`CLOUDFLARE_TUNNEL_TOKEN`).
   - Keine offenen Ports am Rechner.
   - Der Tunnel leitet **nur** den Pfad `/mcp` an den Server weiter. Web-UI, `/api`, `/worker` und `/events` bleiben intern. Der Server prüft das zusätzlich selbst: Anfragen über den Tunnel (eigener Port bzw. Header des Tunnels) dürfen nur `/mcp` erreichen.
   - Optional: Cloudflare Access mit Service-Token als zweite Schranke. Claude kann feste Header mitsenden, das Quine-Token bleibt trotzdem Pflicht.
   - Ein späterer Wechsel auf eigene Domain mit Reverse-Proxy (#60) ändert nur den Weg, nicht diese Regeln.
   - Die Anleitung steht in `docs/betrieb.md`: Tunnel anlegen, öffentlichen Hostnamen nur für `/mcp`, Connector in Claude hinzufügen, Token hinterlegen.

## Baustein A: lesend

Werkzeuge, alle mindestens `viewer`:
- `list_projects`, `get_project` (mit wirksamen Einstellungen, maskiert)
- `list_tasks` (Filter wie die REST-API: Status, Projekt, Suche, archiviert), `get_task` (mit Plänen, Verlauf, PR, Pause, Abhängigkeiten)
- `list_runs`, `get_run`, `get_run_log` (seitenweise, mit Zusammenfassung der Fehlerzeilen wie #170), `get_run_review`
- `list_workers` (Kapazität, laufende Jobs, Netztest), `get_queue` (wartende Jobs mit Grund: pausiert, Grenze, kein Worker)
- `list_flaky_tests` (#225), `get_settings_registry`
- `list_inbox` (Dateien in `inbox/` des Standard-Branches, nur lesen)

## Baustein B: schreibend (erst nach A und mit `mcp.write`)

Werkzeuge mit der Rolle der passenden Route:
- `approve_plan`, `reject_plan` (mit Begründung)
- `pause_task`, `resume_task`, `restart_task`, `cancel_task`
- `archive_task`, `restore_task`
- `set_project_setting`, `reset_project_setting`

Jedes schreibende Werkzeug ist als solches gekennzeichnet (MCP-Annotation `destructiveHint` bzw. `readOnlyHint: false`). Merge und Push gehören **nicht** dazu.

## Abhängigkeit

Neu ist ein MCP-Server-Paket im Server, zum Beispiel `@modelcontextprotocol/sdk`. Die Begründung steht im PR. Version festlegen und auf Lizenz prüfen.

## Tests (verbindlich)

- Jedes Werkzeug ist einer Rolle zugeordnet. Kein Werkzeug ohne Rolle.
- `viewer` darf nicht schreiben. Höchstrolle des Tokens kleiner als die Benutzerrolle wird eingehalten.
- Widerrufenes oder abgelaufenes Token und gesperrter Benutzer ergeben 401.
- `QUINE_UI_TOKEN` an `/mcp` ergibt 401. `mcp.enabled = aus` ergibt 404.
- Kein Secret in irgendeiner Antwort: Testdaten mit bekannten Secrets in Log und Einstellungen.
- Die Ratenbegrenzung greift, die Antwortgröße ist begrenzt.
