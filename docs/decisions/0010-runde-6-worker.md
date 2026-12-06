# Entscheidung 0010: Antworten auf die offenen Fragen aus Runde 6 (Worker)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-worker-offene-fragen.md`.

1. **Ein Worker je Docker-Rechner:** Für Phase 1 so festgelegt. Ein Filter nach Worker-ID für `list()` kommt erst, wenn mehrere Worker auf einem Rechner nötig werden (eigene Entscheidung, SDK-Änderung).
2. **Plan über Datei:** Bleibt. Ein Agent-CLI kann keine eigenen Ereignisse erzeugen; eine Datei ist der einfachste verlässliche Kanal. Der Worker prüft sie mit `planSchema` (zod). `.quine/` ist Arbeitsbereich des Workers und wird nie committet oder gepusht (in Runde 7: `.quine/` in `.git/info/exclude` des Klons). Die Prompts bleiben vorerst im Worker; sie wandern in die Konfiguration, sobald es einen zweiten Agent gibt.
3. **Agent committet nicht:** Richtig. Commit und Push macht der Worker auf dem Host (Runde 7). Branch `quine/<taskId>` passt.
4. **`detect()`:** Bestätigt (so in Entscheidung 0009 verlangt).
5. **`localRepoRoots`:** Gute Lösung, bestätigt.
6. **Doppelte `file_change`:** Zusammenfassen macht die UI (Runde 8), je Lauf nach Pfad. Der Server speichert die Ereignisse unverändert.
7. **401/403 beim Abholen fatal, Herzschlag bei 40 %:** Bestätigt.
8. **Build ohne Änderungen:** Gilt **nicht** als Erfolg, sondern schlägt fehl mit „Der Build hat keine Dateien geändert“. Sonst ginge eine Aufgabe ohne Ergebnis in den Review. Dateien unter `.quine/` zählen nicht als Änderung. Ist `git status` selbst fehlgeschlagen, bleibt der Lauf erfolgreich (wie bisher), weil dann nichts über die Änderungen bekannt ist. Umgesetzt im Review dieses PRs.
9. **`worker-plugins.json`:** Bestätigt; in ARCHITECTURE.md beschrieben.

**Außerdem im Review:**
- Der Test „409 auf Ereignisse“ war wackelig (etwa jeder dritte Lauf rot): Er verlangte, dass der *letzte* Ereignis-Aufruf 409 ist; ein beim Abbruch schon unterwegs gewesener Aufruf konnte danach als Fehler enden. Auch die Reihenfolge im Protokoll taugt nicht (sie ist die der Antworten; in der CI kam ein vorher gestarteter Aufruf nach dem 409 mit 200 an). Die Prüfung verlangt jetzt: ein Aufruf bekam 409, der Lauf endet mit `lock-lost`, kein `complete`/`fail`, die Sandbox ist entfernt.
- `plugins/agent-claude-code/try-run-ergebnis.md` war mit eingecheckt; entfernt, Berichte von `try-run` stehen künftig in `.gitignore`.
