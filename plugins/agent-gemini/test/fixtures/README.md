# Fixtures: Streams von `gemini --output-format stream-json`

Jede `.jsonl`-Datei ist die stdout-Ausgabe eines Laufs, eine JSON-Zeile je Ereignis.

**Alle Dateien sind nachgebaut**, keine ist aufgezeichnet: die Gemini CLI war beim Bau weder installiert noch mit Zugang nutzbar (siehe `../../VERIFIED.md`). Form und Namen (`init`, `message`, `tool_use`, `tool_result`, `error`, `result`, `stats`) folgen der Dokumentation der CLI; Inhalte sind erfunden. Sobald der Betreiber einen echten Lauf gemacht hat (`scripts/try-run.ts`), sollen sie durch echte Aufnahmen ersetzt werden.

- `success.jsonl`: Befehl, Dateiänderungen (relativ, absolut im Klon, außerhalb des Klons, fehlgeschlagen), Antwort in Teilstücken, `result` mit `stats`.
- `result-error.jsonl`: `result` mit `status: error`.
- `limit-hit.jsonl`: Kontingent erschöpft (`RESOURCE_EXHAUSTED`).
- `odd-lines.jsonl`: kaputte und unbekannte Zeilen.

Enthalten sind nur Testdaten, keine Anmeldung.
