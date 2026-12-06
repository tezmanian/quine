# Entscheidung 0016: Aufgabentitel und Wiederholung nach fehlgeschlagenem PR

Stand: 2026-12-06 · freigegeben durch den Betreiber. Anlass: Die erste Aufgabe, die Quine an sich selbst gebaut hat, scheiterte beim Öffnen des PR mit „title is too long (maximum is 256 characters)“. Der ganze Chat-Text war der Titel.

1. **Titel beim Anlegen:** Der Server nimmt die erste Zeile als Titel; der Rest wandert vor die Beschreibung. Titel über 200 Zeichen werden gekürzt (mit „…“), der volle Text steht dann in der Beschreibung.
2. **PR-Titel:** Erste Zeile des Aufgabentitels, höchstens 120 Zeichen. Das gilt auch für Aufgaben, die vor dieser Änderung angelegt wurden.
3. **Wiederholung:** Hat ein Build nichts Neues geändert, der Branch der Aufgabe aber schon eigene Commits gegenüber dem Standard-Branch (Push hat geklappt, PR öffnen nicht), gilt der Build als erfolgreich: kein neuer Commit, kein Push, die Dateien dieser Commits werden gemeldet, und der Server öffnet den PR. Ohne solche Commits bleibt es bei „Der Build hat keine Dateien geändert“ (Entscheidung 0010, Punkt 8). Git-Befehle dafür nur lesend und mit `--no-ext-diff`/`--no-textconv`.
