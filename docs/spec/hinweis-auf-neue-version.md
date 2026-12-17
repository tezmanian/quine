# Hinweis auf neue Version

Quine baut sich selbst; nach Merges muss der Betreiber updaten (`deploy/update.sh` bzw. einzeln `git pull`, `cd deploy`, `docker compose build`, `docker compose up -d`, `docker image prune -f`; die Images baut Quine lokal, ohne `build` startet `up -d` den alten Stand). Damit er das nicht vergisst, zeigt die Web-UI **nur Admins** einen Hinweis „N Änderungen seit dem Deploy“:

- Server und Worker melden ihren Build-Commit (`QUINE_BUILD_SHA` beim Image-Build, sonst `git rev-parse HEAD`). Fehlt er, steht dort „Stand unbekannt“ statt eines falschen Vergleichs.
- Der Server vergleicht den deployten Stand über das SCM-Plugin (mit den vorhandenen Zugangsdaten, ohne neue Geheimnisse) mit `main` des Quine-Repos (`QUINE_REPO_URL`), höchstens alle 15 Minuten, und listet die seitdem gemergten PRs. Ist das Quine-Repo nicht konfiguriert, erscheint weder Hinweis noch Fehler. Ein SCM-Plugin ohne Vergleich zeigt „nicht prüfbar“.
- Hinweise zum Deploy stehen im PR-Text im Abschnitt `## Deploy` (bzw. `## Hinweise zum Deploy`) als Aufzählung, z. B. neue Umgebungsvariablen oder „Worker neu starten“. Der Text ist nicht vertrauenswürdig und wird nur als reiner Text angezeigt.
- Weichen Server und Worker im Stand ab, werden sie markiert; ältere Worker ohne Meldung gelten als „unbekannt“, nicht als abweichend.
- Es gibt kein Update aus der Web-UI; der Hinweis zeigt nur die Befehle.
