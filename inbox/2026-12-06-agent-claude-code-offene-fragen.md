# Runde 5 (sandbox-docker `spawn`, agent-claude-code): offene Fragen und Grenzen

Stand: 2026-12-06. `pnpm typecheck` und `pnpm test` sind grün, `pnpm -r build` läuft durch. Das SDK ist unverändert.

## Offen für den Betreiber

1. **Der echte Lauf mit Token steht aus (Teil C).** Es gab in der Umgebung des Agenten kein `CLAUDE_CODE_OAUTH_TOKEN`. Das Skript `plugins/agent-claude-code/scripts/try-run.ts` ist fertig und mit einem absichtlich ungültigen Token komplett durchgelaufen (Sandbox, Proxy zu `api.anthropic.com` mit echter 401-Antwort, Bericht, Aufräumen). Was zu tun ist, steht in `plugins/agent-claude-code/VERIFIED.md` („Was der Betreiber tun muss“). Bis dahin gelten die Fixtures für Werkzeugaufrufe, abgelehnte Werkzeuge und Limits als **nachgebaut**, nicht aufgezeichnet.
2. **Docker unter Windows ist inzwischen geprüft** (vom Agenten, Docker Desktop lief): 14 Integrationstests grün plus der Internet-Test. `plugins/sandbox-docker/VERIFIED.md` hat dazu eine Zeile; die Zeile „von Hand durch den Betreiber“ bleibt als offen stehen, falls ihr den Lauf trotzdem selbst festhalten wollt.

## Auslegungen und Beobachtungen

3. **`env` nicht als `--env NAME=WERT`, sondern als `--env NAME` mit dem Wert in der Umgebung des Docker-Clients.** Die Aufgabe nennt `--env`; `NAME=WERT` hätte das Token auf der Befehlszeile des Docker-Clients gelassen und damit in der Prozessliste des Hosts. Preis: Namen, die den Docker-Client selbst beeinflussen (`PATH`, `HOME`, `USERPROFILE`, `DOCKER_*`, `*_PROXY`, `LD_*`, …), sind für `spawn(…, { env })` verboten. Für Claude Code reicht das (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, zwei Schalter).
4. **`kill()` trifft den Hauptprozess**, nicht seinen Prozessbaum. Kindprozesse, die `claude` selbst gestartet hat (Befehle des `Bash`-Werkzeugs), laufen bis zum `destroy` der Sandbox weiter. Da die Sandbox nach jedem Lauf entfernt wird, ist das hier unkritisch; wer eine Sandbox für mehrere Läufe wiederverwendet, braucht Prozessgruppen (`setsid`).
5. **`detect()` prüft `claude` auf dem Rechner des Workers**, nicht im Image der Sandbox (die Aufgabe nennt `claude --version`; `detect()` hat keinen Zugriff auf die Sandbox). Auf diesem Windows-Rechner liegt `claude` nicht im Suchpfad, `installed` wäre `false`, obwohl Läufe gehen. Soll `installed` stattdessen heißen „Image enthält claude“ (dann prüft der Worker beim Start einmal `docker run … claude --version`)?
6. **`file_change` nur für `Write`, `Edit`, `MultiEdit`, `NotebookEdit`** nach erfolgreichem Aufruf. Änderungen durch `Bash` (`sed -i`, `git checkout`, Build-Ausgaben) meldet das Plugin nicht; der Worker sollte am Ende ohnehin `git status`/`git diff` im Klon auswerten.
7. **`usage.tokens`** zählt Eingabe- plus Ausgabe-Tokens des Ergebnisses, ohne Cache-Tokens (die den Verbrauch am Limit verzerren würden). Einverstanden?
8. **Allowlist:** `permissions.network` nennt nur `api.anthropic.com`, wie in der Aufgabe. Ob ein echter Lauf mehr braucht, zeigt `VERIFIED.md` nach dem echten Lauf (Kandidaten: Hosts zur Token-Prüfung, Telemetrie ist abgeschaltet).
9. **Neue Flags und Versionen:** Alle Flags aus Entscheidung 0008 gibt es in 2.1.330 (mit `claude --help` im Image bestätigt, `--permission-prompts none` eingeschlossen). Beim Anheben der Version im Dockerfile den Aufruf und die aufgezeichneten Streams neu prüfen (`test/fixtures/real-*.jsonl` neu aufnehmen).
10. **Image:** 1,1 GB, Bau beim ersten `create` dauert einige Minuten (npm, apt). Der Digest des Basis-Images wurde am 2026-12-06 von der Docker-Hub-Registry abgefragt; `codex` steht auf 0.174.0 (aktuelle Version zu diesem Zeitpunkt, nicht im Einsatz getestet, nur `codex --version`).

## Für Runde 6 (Worker)

11. **Limit-Pause:** Meldet `run()` ein `usage` mit `limitHit`, folgt ein `done { ok: false }`. Der Worker sendet `usage` zuerst an `POST /runs/:id/events` (der Server schließt den Job und stellt einen neuen mit `runAfter` ein) und meldet danach **nicht** `fail` für den alten Job (409). Den Lauf mit `cancel(runId)` zu beenden ist nicht nötig, der Prozess ist zu diesem Zeitpunkt schon zu Ende.
12. **Abbruch durch den Server** (`cancel: true` in der Antwort auf `runs/:id/events` oder 409 beim Herzschlag): Der Worker ruft `adapter.cancel(runId)` auf; der `run`-Iterator endet dann mit `done { ok: false, summary: "Lauf abgebrochen" }`.
13. **Ereignisse ohne Verzögerung weiterreichen:** `run()` liefert jedes Ereignis, sobald die CLI die Zeile ausgibt. Das ist zugleich der Herzschlag für die Job-Sperre (`QUINE_LOCK_MS`, 5 Minuten): Ein Agent, der länger als 5 Minuten schweigt (lange Werkzeugaufrufe), braucht zusätzlich `POST /worker/jobs/:id/heartbeat`.

## Abhängigkeiten

Keine neuen Pakete. `plugins/agent-claude-code` hat keine Laufzeitabhängigkeiten außer dem SDK; als Entwicklungsabhängigkeiten `@quine/core` und `@quine/plugin-sandbox-docker` (für die Tests und das Skript `try-run`).
