# Entscheidung 0011: GitHub-SCM, Push und Pull Request (Runde 7)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Diese Datei ist die Freigabe für die genannte Änderung an `packages/plugin-sdk`.

## 1. Zugangsdaten für Git (SDK-Änderung)

`ScmProvider.cloneUrl` würde ein Token in die URL legen; es stünde dann in `.git/config` des Klons (in der Sandbox lesbar) und auf der Befehlszeile (in der Prozessliste des Hosts). Neu im SDK: `ScmProvider.gitAuth(repoUrl)` liefert Umgebungsvariablen für genau einen Git-Prozess. Für GitHub: `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`. `cloneUrl` liefert nur noch die URL ohne Zugangsdaten.

## 2. Wer was tut

- **Worker (Host):** Nach einem erfolgreichen `build` commit und push im Klon. Er lädt dafür zusätzlich das SCM-Plugin des Projekts (`QUINE_SCM_PLUGIN`).
  - Vorher `.quine/` in `.git/info/exclude` eintragen (Entscheidung 0010, Punkt 2).
  - Alle Git-Befehle mit `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (Entscheidung 0007, Punkt 6).
  - Commit: `git add -A`, Autor und Committer aus `QUINE_GIT_AUTHOR_NAME`/`QUINE_GIT_AUTHOR_EMAIL` (Standard `Quine`/`quine@localhost`), Nachricht `<Titel der Aufgabe>` + Leerzeile + `Quine-Task: <taskId>`.
  - Push nur `HEAD:refs/heads/quine/<taskId>`, nie `--all`, nie Tags, nie `--force`. Zugangsdaten über `gitAuth`.
  - Ergebnis an den Server: `result.push = { branch, commit }`.
- **Server:** Öffnet nach dem gemeldeten Push über `ScmProvider.openPullRequest` den PR (Basis: Standard-Branch des Projekts, Konfiguration `defaultBase`, Standard `main`), speichert ihn am Lauf (`run.pullRequest = { number, url }`) und setzt die Aufgabe auf `in-review`. Bei einer erneuten Umsetzung derselben Aufgabe (nach `changes-requested`) wird kein zweiter PR geöffnet, sondern der vorhandene weiterbenutzt und kommentiert.
- **PR-Text:** Ziel (Aufgabe), Plan (Zusammenfassung, Schritte), geänderte Dateien, Zusammenfassung des Agents, Hinweis „Erstellt von Quine, Aufgabe <taskId>“.

## 3. Merge erkennen

Phase 1 ohne Webhooks: Der Server fragt jede Minute (`QUINE_PR_POLL_MS`, Standard 60 000) für alle Aufgaben in `in-review` `getPullRequest` ab. `merged` → `merged` (Aufgabe `done`), `closed` ohne Merge → `pr-closed` (Aufgabe `cancelled`). Webhooks kommen mit der Ticket-Annahme in Phase 2.

## 4. Repo-URL prüfen (Entscheidung 0007, Punkt 3)

Beim Anlegen eines Projekts prüft der Server `repoUrl` gegen die Hosts aus `permissions.network` des gewählten SCM-Plugins (für GitHub nur `https://github.com/<owner>/<repo>`). Alles andere → 400.

## 5. Token

Ein fein granuliertes Token (`GITHUB_TOKEN`) mit Zugriff nur auf die nötigen Repos, Berechtigungen *Contents: Read and write* und *Pull requests: Read and write*. Server und Worker lesen es aus `QUINE_DATA_DIR/.env`. Es geht nie in die Sandbox.
