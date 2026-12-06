# @quine/plugin-scm-github

`ScmProvider` für GitHub über Octokit (`@octokit/rest`). Entscheidung 0011.

## Einrichten

1. Ein **fein granuliertes Token** anlegen (GitHub → Settings → Developer settings → Personal access tokens → Fine-grained): nur die nötigen Repos, Berechtigungen **Contents: Read and write** und **Pull requests: Read and write**.
2. Als Secret ablegen: `GITHUB_TOKEN=<Token>` in `<QUINE_DATA_DIR>/.env` des Servers **und** des Workers (steht in `.gitignore`) oder als Umgebungsvariable. Das Token gelangt nie in die Sandbox.
3. Beim Anlegen eines Projekts: `scmPlugin: "@quine/plugin-scm-github"`, `repoUrl: "https://github.com/<owner>/<repo>"`. Andere Adressen lehnt der Server mit 400 ab.
4. Optional in `plugins.json` (Server): `"@quine/plugin-scm-github": { "defaultBase": "main" }` – der Branch, in den Pull Requests zielen.

## Was das Plugin tut

| Methode | Verhalten |
| --- | --- |
| `cloneUrl(repoUrl)` | `https://github.com/<owner>/<repo>.git`, nie mit Zugangsdaten |
| `gitAuth(repoUrl)` | `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`; nur für einen Git-Prozess, nie loggen |
| `openPullRequest` | `pulls.create`; gibt es für den Branch schon einen offenen PR (422), wird er zurückgegeben |
| `getPullRequest` | `open`, `closed` oder `merged` |
| `comment` | Kommentar unter dem PR (`issues.createComment`) |

Fehler der API sind `ScmError` mit klarer Meldung (HTTP-Status, Text von GitHub, Hinweis bei 401/403/404). **Das Token steht nie in einer Meldung**, auch nicht, wenn GitHub es selbst zurückgibt (es wird durch `***` ersetzt).

Rechte laut Manifest: Netzwerk `api.github.com`, `github.com`; Secret `GITHUB_TOKEN`; kein Prozess, kein Dateizugriff.

## Tests

`pnpm --filter @quine/plugin-scm-github test`: gegen eine gemockte API mit msw (`msw/node`), dazu das Laden über den Plugin-Host. Begründung für msw statt nock: msw fängt `fetch` ab, das Octokit benutzt, prüft Anfrage und Header, ohne den Code zu verändern.

Ein echter Lauf gegen GitHub: `pnpm -r build`, dann `pnpm --filter @quine/worker try-pr -- --repo owner/name --cleanup` (siehe `VERIFIED.md`).
