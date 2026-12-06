# Verifizierung: plugins/scm-github

Stand: 2026-12-06 (Runde 7). Octokit: `@octokit/rest` 22.0.1.

**Der echte Lauf gegen GitHub steht noch aus.** In der Umgebung, in der der Agent gearbeitet hat, gab es weder ein `GITHUB_TOKEN` noch ein Test-Repo. Alles, was ohne Token prüfbar war, ist unten festgehalten; der Rest ist die Aufgabe des Betreibers.

## Was der Betreiber tun muss (ca. 5 Minuten)

1. Ein leeres Test-Repo auf GitHub anlegen (privat oder öffentlich; es braucht einen ersten Commit, z. B. eine README).
2. Ein **fein granuliertes Token** nur für dieses Repo: *Contents: Read and write*, *Pull requests: Read and write*. Nicht in den Chat oder ins Repo kopieren.
3. Als Secret ablegen: Umgebungsvariable `GITHUB_TOKEN` oder eine Zeile `GITHUB_TOKEN=<Token>` in `QUINE_DATA_DIR/.env` (Standard `./data/.env`, steht in `.gitignore`).
4. Im Repo: `pnpm -r build`, dann
   `pnpm --filter @quine/worker try-pr -- --repo <owner>/<name> --cleanup --report try-pr-ergebnis.md`
   Das Skript klont das Test-Repo (Token nur als Umgebung des Git-Prozesses), prüft, dass `.git/config` keine Zugangsdaten enthält, legt mit dem Docker-Sandbox-Plugin eine Sandbox über `create({ repoUrl, gitEnv })` an (so wird der Klon eines **privaten** Repos wirklich geprüft; Docker nötig, `--no-sandbox` überspringt den Schritt), prüft dort `hostPath`, `.git/config`, `docker inspect` und die Umgebung des Containers auf Zugangsdaten, pusht `quine/try-<zeit>` mit einer Datei über denselben Weg wie der Worker, öffnet den PR, fragt ihn ab, kommentiert, öffnet noch einmal für denselben Branch (muss denselben PR liefern), gibt die PR-URL aus und räumt mit `--cleanup` auf (PR schließen, Branch löschen, beides prüfen). Ohne `--cleanup` bleiben PR und Branch zum Ansehen stehen.
5. Den Bericht unten unter „Ergebnis des echten Laufs“ einfügen. Außerdem von Hand ansehen: Sieht der PR (Titel, Text) richtig aus? Steht im Commit der Autor „Quine“?
6. Auffälligkeiten festhalten, besonders:
   - Braucht Git oder die API einen weiteren Host als `api.github.com` und `github.com` (z. B. bei Umleitungen)? Dann mit Begründung in `quine-plugin.json` und in der README ergänzen.
   - Gibt es Fehlermeldungen von GitHub, die das Plugin schlecht übersetzt (403 durch fehlende Berechtigung, 404 bei fehlendem Zugriff, 422 bei Branch ohne Unterschied)?
   - Ein **privates Repo** (nötig vor dem Einsatz an `tezmanian/quine`): Der Klon der Sandbox bekommt die Zugangsdaten über `gitEnv` (Entscheidung 0012); `try-pr` prüft genau das im Schritt „Sandbox mit gitEnv anlegen“.

## Ergebnis des echten Laufs

_Noch nicht ausgeführt._ (Hier den Bericht von `try-pr` einfügen: Datum, Umgebung, Repo-Art, PR-URL, Dauer je Schritt, Auffälligkeiten.)

## Was ohne Token belegt ist

- 45 Tests im Plugin gegen eine gemockte API (msw), darunter: Form der `repoUrl` (16 abgelehnte Formen), `cloneUrl` ohne Zugangsdaten, `gitAuth` genau wie in Entscheidung 0011, PR anlegen (Branch, Basis, Titel, Text), vorhandener PR bei 422, die drei Zustände von `getPullRequest`, Kommentar, Fehlermeldungen für 401/403/404/500 und Netzfehler, Token wird auch dann aus Meldungen entfernt, wenn GitHub es zurückgibt, ohne Token wird die API nicht gerufen.
- Laden über den Plugin-Host: Rechte genau `api.github.com`, `github.com`, `GITHUB_TOKEN`; `defaultBase` mit Standard `main`; andere Secrets sind unerreichbar.
- Im Worker mit einem echten lokalen Git-Remote (bare repo): nur der Arbeits-Branch wird gepusht, `.quine/` nicht, Hooks im Klon laufen nicht, das Token steht weder in Argumenten noch in `.git/config`, ein verändertes Git-Konfigurations-Verzeichnis bricht ab. Der Header aus `gitAuth` selbst (`http.https://github.com/.extraheader`) ist **nicht** gegen GitHub getestet: Das ist der Zweck des echten Laufs.

## Nicht belegt

- Dass GitHub den Header `AUTHORIZATION: basic base64(x-access-token:TOKEN)` über `GIT_CONFIG_*` annimmt (so dokumentiert, aber nur der echte Lauf zeigt es mit dem Git des Betreibers; benötigt Git ab 2.31 für `GIT_CONFIG_COUNT`).
- Verhalten bei Ratenbegrenzung (HTTP 403/429 mit `retry-after`): Die Meldung nennt „Limit erreicht“, das Plugin wartet nicht.
- Fork-Workflows, geschützte Branches, erforderliche Prüfungen: nicht behandelt.
