# @quine/plugin-scm-github

`ScmProvider` für GitHub über Octokit (`@octokit/rest`). Entscheidung 0011.

## Einrichten

1. Ein **fein granuliertes Token** anlegen (GitHub → Settings → Developer settings → Personal access tokens → Fine-grained): nur die nötigen Repos, Berechtigungen **Contents: Read and write** und **Pull requests: Read and write**. Für die Reparatur roter CI (Entscheidung 0022) zusätzlich **Actions: Read and write**: *Read* für die CI-Jobs zum Kopf-Commit und ihre Logs, *Write* für „Re-run failed jobs“. Für den automatischen Merge (Entscheidung 0030) genügen Contents und Pull requests „Read and write"; Schutzregeln des Branches gelten weiter und können den Merge mit 405 verhindern (Quine kommentiert dann einmal je Kopf). Ein Recht „Checks“ gibt es für fein granulierte Tokens nicht; das Plugin liest dann die Jobs der Workflow-Läufe statt der Check-Runs (nur GitHub Actions, Checks anderer Dienste sieht es so nicht). Fehlt das Recht, startet Quine die CI nicht neu und liest die Logs nur, soweit das Token es erlaubt.
2. Als Secret ablegen: `GITHUB_TOKEN=<Token>` in `<QUINE_DATA_DIR>/.env` des Servers **und** des Workers (steht in `.gitignore`) oder als Umgebungsvariable. Das Token gelangt nie in die Sandbox.
3. Beim Anlegen eines Projekts: `scmPlugin: "@quine/plugin-scm-github"`, `repoUrl: "https://github.com/<owner>/<repo>"`. Andere Adressen lehnt der Server mit 400 ab.
4. Optional in `plugins.json` (Server): `"@quine/plugin-scm-github": { "defaultBase": "main" }` – der Branch, in den Pull Requests zielen.

## Was das Plugin tut

| Methode | Verhalten |
| --- | --- |
| `cloneUrl(repoUrl)` | `https://github.com/<owner>/<repo>.git`, nie mit Zugangsdaten |
| `gitAuth(repoUrl)` | `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`; nur für einen Git-Prozess, nie loggen |
| `openPullRequest` | `pulls.create`; gibt es für den Branch schon einen offenen PR (422), wird er zurückgegeben |
| `getPullRequest` | `open`, `closed` oder `merged`; dazu `mergeable` (Entscheidung 0027): `false` nur bei echten Konflikten mit dem Ziel-Branch (`mergeable: false` bei GitHub, nicht `mergeable_state` wie `blocked` oder `behind`), `true` wenn mergebar, fehlt, solange GitHub noch rechnet (`null`) |
| `comment` | Kommentar unter dem PR (`issues.createComment`) |
| `getChecks` | Kopf-Commit des PR und die Check-Runs dazu (paginiert), abgebildet auf `CheckRun`; bei 403 (fein granuliertes Token) die Jobs der Workflow-Läufe zum Kopf-Commit über die Actions-API |
| `getCheckLog` | Ende des Job-Logs (höchstens `maxBytes`), ohne ANSI-Sequenzen und ohne Token. GitHub leitet auf einen anderen Host weiter (vorab signierte Adresse): Das Plugin folgt von Hand, nur über https und nur zu `*.actions.githubusercontent.com` und `*.blob.core.windows.net`, und schickt dorthin **keinen** Authorization-Header |
| `rerunFailedChecks` | Workflow-Läufe zum Kopf-Commit, die fehlgeschlagen sind, per „Re-run failed jobs“ neu starten; 403 ohne Actions-Recht: klare Meldung |
| `listReviewFeedback` | Reviews (`pulls.listReviews`), Zeilen-Kommentare (`pulls.listReviewComments`) und Kommentare der Unterhaltung des PR (`issues.listComments`, `kind: "comment"`, ohne Datei, id `issue:<commentId>`, auch ohne Reviews; Grundlage der `/quine`-Aufträge, Entscheidung 0027 B), paginiert, nur von `author_association` OWNER, MEMBER oder COLLABORATOR; PENDING und DISMISSED entfallen; `since` gilt für Reviews (`submitted_at`) und Unterhaltungs-Kommentare (`created_at`); Kommentar-id `<reviewId>:<commentId>`. Zum Lesen genügt das Token-Recht „Pull requests: Read“ |
| `mergePullRequest` | Squash-Merge (`pulls.merge`, `merge_method: squash`) mit `sha` = erwarteter Kopf (Entscheidung 0030); liefert den Merge-Commit. Hat sich der Kopf geändert: 409; Schutzregeln des Branches, fehlende Freigabe oder Checks: 405; fehlende Rechte: 403; ungültige Anfrage: 422. Jeder dieser Fälle ist ein `ScmError` mit Status und eigener Meldung, ohne Token |
| `listPullRequestFiles` | Geänderte Dateien des PR (`pulls.listFiles`, 100 je Seite), höchstens 3000 Pfade (mehr liefert GitHub nicht; der Server mergt bei 3000 oder mehr nie automatisch); bei Umbenennung auch der alte Pfad |
| `getCommitChecks` | Check-Runs eines beliebigen Commits (z. B. des Merge-Commits), paginiert, mit demselben Rückfall auf die Jobs der Workflow-Läufe bei 403 wie `getChecks` |
| `commitsBehindBase` | **Zusatz außerhalb des SDK:** Kopf des PR und wie viele Commits des Basis-Branchs ihm fehlen (`compare`, `behind_by`); der Server prüft damit „aktuell zum Standard-Branch“ |

Fehler der API sind `ScmError` mit klarer Meldung (HTTP-Status, Text von GitHub, Hinweis bei 401/403/404). **Das Token steht nie in einer Meldung**, auch nicht, wenn GitHub es selbst zurückgibt (es wird durch `***` ersetzt).

Hinweis zu `listReviewFeedback`: Der Filter auf `author_association` ist die erste Stufe; ein COLLABORATOR kann auf GitHub auch nur Leserechte haben. Deshalb sollte zusätzlich `approvers` im Tracker-Plugin gesetzt sein (leer heißt „jeder mit diesen Rechten“). Der Wert hängt an der Sicht des Tokens; fehlt er, fällt der Beitrag weg.

Rechte laut Manifest: Netzwerk `api.github.com`, `github.com` sowie `*.actions.githubusercontent.com` und `*.blob.core.windows.net` (nur für die Weiterleitung beim Abruf von Job-Logs); Secret `GITHUB_TOKEN`; kein Prozess, kein Dateizugriff.

## Tests

`pnpm --filter @quine/plugin-scm-github test`: gegen eine gemockte API mit msw (`msw/node`), dazu das Laden über den Plugin-Host. Begründung für msw statt nock: msw fängt `fetch` ab, das Octokit benutzt, prüft Anfrage und Header, ohne den Code zu verändern.

Ein echter Lauf gegen GitHub: `pnpm -r build`, dann `pnpm --filter @quine/worker try-pr -- --repo owner/name --cleanup` (siehe `VERIFIED.md`).
