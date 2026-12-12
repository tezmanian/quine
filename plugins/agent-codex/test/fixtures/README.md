# Fixtures: Streams von `codex exec --json`

Jede `.jsonl`-Datei ist die stdout-Ausgabe eines Laufs, eine JSON-Zeile je Ereignis.

| Datei | Herkunft |
| --- | --- |
| `real-no-network.jsonl` | **Aufgezeichnet** mit codex-cli 0.174.0 (Sandbox-Image) am 2026-12-12, ohne Anmeldung und ohne erreichbares Netz (Proxy antwortet 403). Der Lauf endet von selbst nicht (Wiederverbindungen); aufgenommen wurde mit `timeout 40`, Exitcode 124. Zeigt `thread.started`, `turn.started`, `error` (Wiederverbindung), `item.completed` mit `item.type: "error"`. |
| alle übrigen | **Nachgebaut** nach dem Format aus der Dokumentation/Quelle der CLI (Ereignis- und Elementnamen auch in der Binärdatei 0.174.0 vorhanden), Inhalte erfunden. Sie sind **keine** Aufnahmen. Sobald der Betreiber einen echten Lauf gemacht hat (`scripts/try-run.ts`, siehe `VERIFIED.md`), sollen sie durch echte Aufnahmen ersetzt werden. |

Nachgebaut sind: `success-command-file.jsonl` (Befehl, Dateiänderungen inkl. Pfade außerhalb, MCP-Aufruf, Nachricht, `turn.completed` mit usage), `turn-failed.jsonl`, `limit-hit.jsonl` (Wortlaut des Limits aus den Zeichenketten der Binärdatei), `odd-lines.jsonl` (kaputte und unbekannte Zeilen).

Die Aufnahme enthält nur Testdaten (zufällige Thread-ID, keine Anmeldung).
