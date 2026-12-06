# Entscheidung 0009: Antworten auf die offenen Fragen aus Runde 5 (agent-claude-code)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-agent-claude-code-offene-fragen.md`.

1. **Echter Lauf:** Führt der Betreiber mit `try-run` aus, bevor PR #6 gemergt wird. Ergebnis in `plugins/agent-claude-code/VERIFIED.md`.
2. **Docker unter Windows:** Der Lauf des Agenten auf dem Rechner des Betreibers zählt. Die offene Zeile in `plugins/sandbox-docker/VERIFIED.md` entfällt.
3. **`--env NAME` statt `NAME=WERT`:** Richtig so. Das Token gehört nicht auf eine Befehlszeile. Die Sperrliste für Namen, die den Docker-Client beeinflussen, bleibt.
4. **`kill()` nur Hauptprozess:** Akzeptiert, weil jede Sandbox nach dem Lauf entfernt wird. Wiederverwendete Sandboxes sind nicht geplant; falls doch, kommen Prozessgruppen dazu.
5. **`detect()`:** `installed` bedeutet „das Sandbox-Image enthält `claude`“, nicht „`claude` liegt auf dem Rechner des Workers“. Das Plugin bekommt die Konfiguration `imageVersion` (die Version im Image, Standard `2.1.330` wie im Dockerfile) und meldet `installed: true` mit dieser Version, wenn das Secret gesetzt ist. Der Worker prüft beim Start einmal mit einer kurzlebigen Sandbox `claude --version` und bricht ab, wenn die Version nicht passt (Runde 6).
6. **`file_change` nur für Datei-Werkzeuge:** Passt. Der Worker wertet nach dem Lauf `git status --porcelain` im Klon aus und meldet daraus die vollständige Liste der geänderten Dateien (Runde 6).
7. **`usage.tokens` ohne Cache-Tokens:** Einverstanden.
8. **Allowlist:** Bleibt `api.anthropic.com`, bis der echte Lauf etwas anderes zeigt.
9. **Versionswechsel:** Beim Anheben von `CLAUDE_CODE_VERSION` sind Aufruf und `test/fixtures/real-*.jsonl` neu zu prüfen. Steht so im README des Plugins.
10. **Image-Größe und Bauzeit:** Akzeptiert.
11.–13. **Hinweise für den Worker:** Übernommen in `prompts/06-worker.md`.
