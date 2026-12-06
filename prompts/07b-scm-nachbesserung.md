Lies AGENTS.md, SPEC.md, ARCHITECTURE.md und docs/decisions/0012-runde-7-scm.md. Fertig ist die Runde erst, wenn `pnpm -r build`, `pnpm typecheck` und `pnpm test` grün sind.

Aufgabe: Runde 7 nach Entscheidung 0012 nachbessern. `packages/plugin-sdk` wurde vom Betreiber geändert (`Run.pullRequest`, `SandboxProvider.create({ gitEnv })`, `Workspace.hostPath`). Übernehmen, NICHT weiter ändern.

1. `plugins/sandbox-docker`: `gitEnv` nur an den Klon-Prozess auf dem Host (zusätzlich zur bisherigen Umgebung), nie in den Container, nie in Logs oder Fehlermeldungen. `hostPath` am Workspace setzen. Tests: Klon eines Repos, das ohne `gitEnv` nicht klonbar ist (z. B. lokales Remote über `insteadOf`-Umgebung oder ein http-Testserver mit Basic Auth), Wert erscheint nicht in `docker inspect`, Argumenten oder Fehlern.
2. `apps/worker`: `gitEnv` aus `ScmProvider.gitAuth(repoUrl)` an `create` übergeben. Commit und Push über `ws.hostPath`; Berechnung aus `workDir` entfernen. Ohne `hostPath` schlägt der Push mit klarer Meldung fehl.
3. `apps/server` und `plugins/storage-sqlite`: `Run.pullRequest` aus dem SDK benutzen, `RunWithPr` entfernen.
4. `apps/worker/scripts/try-pr.ts`: zusätzlich einen Lauf mit `SandboxProvider.create` gegen das (private) Test-Repo, um den Klon mit `gitEnv` echt zu prüfen.
5. ARCHITECTURE.md anpassen.
