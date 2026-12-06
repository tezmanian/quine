Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/ (vor allem 0007, 0010 und 0011). Ändere packages/plugin-sdk nicht (`ScmProvider.gitAuth` hat der Betreiber schon ergänzt). Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

## Teil A: `plugins/scm-github`

- `ScmProvider` über Octokit (aktuelle Doku prüfen). Token aus Secret `GITHUB_TOKEN`.
- `cloneUrl`: URL ohne Zugangsdaten. `gitAuth`: Umgebungsvariablen mit Authorization-Header wie in Entscheidung 0011, Punkt 1.
- `openPullRequest`, `getPullRequest`, `comment`. Fehler der API mit klarer Meldung, Token nie in Meldungen oder Logs.
- `quine-plugin.json`: `extensionPoint: "scm"`, Netzwerk `api.github.com`, `github.com`, Secret `GITHUB_TOKEN`, Konfiguration `defaultBase` (Standard `main`).
- Tests gegen eine gemockte API (msw oder nock, Begründung im PR-Text).

## Teil B: `apps/worker`

- Lädt zusätzlich das SCM-Plugin (`QUINE_SCM_PLUGIN`).
- Nach erfolgreichem `build`: `.quine/` in `.git/info/exclude`, commit und push genau nach Entscheidung 0011, Punkt 2. Zugangsdaten nur über `gitAuth` als Umgebung dieses einen Git-Prozesses.
- Ergebnis `result.push = { branch, commit }`. Scheitert der Push, schlägt der Lauf mit der ersten Zeile der Git-Meldung fehl (ohne Token).
- Tests mit einem echten lokalen Git-Remote (bare repo), inklusive: nur der Arbeits-Branch wird gepusht, `.quine/` nicht im Commit, Hooks im Klon werden nicht ausgeführt, Token taucht nicht in Argumenten oder `.git/config` auf.

## Teil C: `apps/server`

- Nimmt `result.push` an, öffnet den PR (bzw. benutzt den vorhandenen weiter und kommentiert ihn), speichert `run.pullRequest`, Aufgabe → `in-review`.
- PR-Abfrage alle `QUINE_PR_POLL_MS`: `merged` → `done`, geschlossen ohne Merge → `cancelled` (über `next()` mit `merged` bzw. `pr-closed`).
- Prüft `repoUrl` beim Anlegen eines Projekts gegen die Netzwerk-Hosts des SCM-Plugins (Entscheidung 0011, Punkt 4).
- API liefert den PR-Link an Aufgabe und Lauf.
- Tests mit einem Fake-SCM-Plugin.

## Teil D: echter Lauf (manuell, durch den Betreiber)

Ein Skript `apps/worker/scripts/try-pr.ts`, das gegen ein vom Betreiber angegebenes GitHub-Test-Repo (`--repo owner/name`) mit echtem Token einen Branch `quine/try-<zeit>` mit einer Datei pusht und einen PR öffnet, die PR-URL ausgibt und danach (mit `--cleanup`) den PR schließt und den Branch löscht. Ergebnis in `plugins/scm-github/VERIFIED.md`.

ARCHITECTURE.md und SPEC.md anpassen.
