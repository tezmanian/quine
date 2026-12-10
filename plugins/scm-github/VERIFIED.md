# Verifizierung: plugins/scm-github

Stand: 2026-12-06 (Runde 7). Octokit: `@octokit/rest` 22.0.1.

**Der echte Lauf gegen GitHub ist erfolgreich** (siehe „Ergebnis des echten Laufs“). In der Umgebung, in der der Agent gearbeitet hat, gab es weder ein `GITHUB_TOKEN` noch ein Test-Repo. Alles, was ohne Token prüfbar war, ist unten festgehalten; der Rest ist die Aufgabe des Betreibers.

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

Ausgeführt vom Betreiber am 2026-12-06 (Windows 11, Docker Desktop) gegen das **private** Repo `tezmanian/quine-test` mit einem fein granulierten Token (*Contents* und *Pull requests*: Read and write). Alle Schritte grün:

| Schritt | Dauer |
| --- | --- |
| Repo ansehen (Standard-Branch `main`, privat, `push=true`) | 471 ms |
| Klonen mit Zugangsdaten nur als Umgebung; `.git/config` ohne Zugangsdaten | 777 ms |
| Sandbox mit `gitEnv` (Klon auf dem Host; Zugangsdaten nicht in `.git/config`, `docker inspect` oder der Umgebung des Containers) | 3 939 ms |
| Commit und Push von `quine/try-20261206183908` | 1 628 ms |
| Pull Request öffnen (#1) | 1 253 ms |
| Pull Request abfragen (offen) | 381 ms |
| Kommentar schreiben | 572 ms |
| Zweites `openPullRequest` für denselben Branch liefert denselben PR | 965 ms |
| Pull Request schließen | 1 377 ms |
| Branch löschen | 1 227 ms |

Damit belegt: GitHub nimmt den Header aus `gitAuth` über `GIT_CONFIG_*` an (Klon und Push, privates Repo); `api.github.com` und `github.com` reichen.

Auffällig, aber harmlos: Octokit schreibt beim erwarteten 422 des zweiten `openPullRequest` eine Zeile mit Methode, Pfad und Request-ID auf die Konsole (keine Zugangsdaten). Kann später über einen eigenen `log`-Parameter von Octokit stummgeschaltet werden.

## Was ohne Token belegt ist

- 45 Tests im Plugin gegen eine gemockte API (msw), darunter: Form der `repoUrl` (16 abgelehnte Formen), `cloneUrl` ohne Zugangsdaten, `gitAuth` genau wie in Entscheidung 0011, PR anlegen (Branch, Basis, Titel, Text), vorhandener PR bei 422, die drei Zustände von `getPullRequest`, Kommentar, Fehlermeldungen für 401/403/404/500 und Netzfehler, Token wird auch dann aus Meldungen entfernt, wenn GitHub es zurückgibt, ohne Token wird die API nicht gerufen.
- Laden über den Plugin-Host: Rechte genau `api.github.com`, `github.com`, `GITHUB_TOKEN`; `defaultBase` mit Standard `main`; andere Secrets sind unerreichbar.
- Im Worker mit einem echten lokalen Git-Remote (bare repo): nur der Arbeits-Branch wird gepusht, `.quine/` nicht, Hooks im Klon laufen nicht, das Token steht weder in Argumenten noch in `.git/config`, ein verändertes Git-Konfigurations-Verzeichnis bricht ab. Der Header aus `gitAuth` selbst (`http.https://github.com/.extraheader`) ist **nicht** gegen GitHub getestet: Das ist der Zweck des echten Laufs.

- Auto-Merge (Entscheidung 0030) gegen die gemockte API: Squash-Merge mit `sha` und Commit-SHA im Ergebnis, Fehler 403/405/409/422 mit Status und ohne Token, Dateien paginiert und bei 3000 abgeschnitten, Commit-Checks mit Rückfall auf die Actions-API, `commitsBehindBase`. Gegen echtes GitHub **nicht** geprüft (kein Token in der Sandbox).

## Nicht belegt

- Verhalten bei Ratenbegrenzung (HTTP 403/429 mit `retry-after`): Die Meldung nennt „Limit erreicht“, das Plugin wartet nicht.
- Fork-Workflows, geschützte Branches, erforderliche Prüfungen: nicht behandelt.
