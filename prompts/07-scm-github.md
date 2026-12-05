Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `plugins/scm-github` an, das `ScmProvider` erfüllt.

- GitHub-REST-API über Octokit (aktuelle Doku prüfen), Token aus Secret `GITHUB_TOKEN` (fein granuliert: Contents und Pull Requests, nur ausgewählte Repos).
- Push des Branches erfolgt im Worker per Git; das Plugin öffnet und liest Pull Requests und schreibt Kommentare.
- `factory-plugin.json`: `extensionPoint: "scm"`, Netzwerk `api.github.com`, `github.com`.

Tests gegen gemockte API (z. B. nock oder msw).
