# @quine/plugin-scm-gitlab

`ScmProvider` für GitLab.com und selbst betriebene GitLab-Instanzen über die REST-API v4 (`/api/v4`, eigener schlanker Client auf `fetch`, keine Fremdabhängigkeit). Entscheidung 0041, Baustein B. Zielversion: eine aktuelle GitLab-Version in der Free-Stufe. Ein Pull Request ist ein Merge Request (MR); die Nummer ist die `iid`. Abfrage im Takt, keine Webhooks.

Ticketsystem und Code-Hoster sind frei kombinierbar; das GitLab-Ticketplugin ist `plugins/tracker-gitlab-issues` (Baustein C).

## Einrichten

1. **Token** anlegen: persönliches Token eines Bot-Kontos oder Projekt-/Gruppen-Token. Mindestrechte: Scope `api` und die Rolle **Developer** (oder höher) im Projekt.
2. Als Secret ablegen: `GITLAB_TOKEN=<Token>` in `<QUINE_DATA_DIR>/.env` des Servers **und** des Workers oder als Umgebungsvariable. Das Token gelangt nie in die Sandbox.
3. In `<QUINE_DATA_DIR>/plugins.json` eintragen (ohne diesen Eintrag ist das Plugin nicht eingerichtet; jeder Aufruf meldet „baseUrl fehlt“): `"@quine/plugin-scm-gitlab": { "baseUrl": "https://gitlab.com" }`. Optional `"caFile": "/data/ca.pem"` für eine Instanz mit eigener Zertifizierungsstelle (PEM, zusätzlich zu den Systemzertifikaten; **die TLS-Prüfung ist nie abschaltbar**). Bei Installation unter einem Unterverzeichnis darf `baseUrl` einen Pfad haben.
4. Den Host in `QUINE_NETWORK_EXTRA` des Workers eintragen, damit die Sandbox klonen und pushen kann.
5. Beim Anlegen eines Projekts: `scmPlugin: "@quine/plugin-scm-gitlab"` (Kurzname `gitlab`), `repoUrl: "https://gitlab.com/<namespace>/<projekt>"`; verschachtelte Gruppen (`…/gruppe/untergruppe/projekt`) sind erlaubt.

**Wichtig – Pipelines starten beim Push.** GitLab CI läuft schon beim Push auf einen Branch, auch auf den Branch von Quine (`quine/*`, `quine-wip/*`, nicht geschützt). Geheimnisse in CI/CD-Variablen deshalb als **geschützte Variablen** anlegen. Das Plugin kann das nicht prüfen. Siehe `docs/betrieb.md`, Abschnitt 6f.

## Was das Plugin tut

| Methode | GitLab |
| --- | --- |
| `cloneUrl` | `<baseUrl>/<namespace>/<projekt>.git`, nie mit Zugangsdaten |
| `gitAuth` | `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.<baseUrl>/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(oauth2:TOKEN)>`; nur für einen Git-Prozess |
| `openPullRequest` | `POST /merge_requests`; gibt es für den Branch schon einen offenen MR (409/422), wird er gesucht und zurückgegeben |
| `getPullRequest` | `open`, `closed`, `merged`; `mergeable` aus `detailed_merge_status`/`has_conflicts` (`false` nur bei Konflikten; bei `checking` bis zu drei Nachfragen) |
| `comment` | `POST /merge_requests/{iid}/notes` |
| `getChecks`, `getCommitChecks` | je Ref und Quelle die neueste Pipeline des Commits (`/pipelines?sha=`), jeder Job ein Lauf (`job:<id>`); Pipeline ohne Jobs: `pipeline:<id>` |
| `getCheckLog` | `/jobs/{id}/trace` (bei `pipeline:<id>` die fehlgeschlagenen Jobs); nur das Ende bis `maxBytes`, ohne ANSI, ohne Token |
| `rerunFailedChecks` | `POST /pipelines/{id}/retry` für fehlgeschlagene Pipelines des Kopfes |
| `listReviewFeedback` | Diskussionen des MR ohne System-Notizen; nur Konten mit Rolle Developer oder höher (`/members/all/{id}`); alle Beiträge sind `kind: "comment"` |
| `mergePullRequest` | prüft den Kopf, dann `PUT /merge` mit `sha`, `squash: true`; 405/406/409 mit klarer Meldung |
| `listPullRequestFiles` | `/merge_requests/{iid}/diffs` (Rückfall `/changes`), höchstens 3000 Pfade |
| `deleteBranch`, `listBranches` | nur `quine-wip/*`; idempotent; höchstens 1000 |
| `getBranchHead`, `compareToBase` | Zusatz außerhalb des SDK wie beim GitHub-Plugin (`/repository/branches`, `/repository/compare` in beide Richtungen) |

Nicht vorhanden (bewusst): `commitsBehindBase`, `staleness`, `getPullRequestDiff` (Baustein D) sowie Fähigkeiten, die GitLab Free nicht bietet (Review-Urteile, Merge-Trains).

Fehler sind `ScmError` mit klarer Meldung (Status, Text von GitLab, Hinweis bei 401/403/404). **Das Token steht nie in einer Meldung.** Weiterleitungen werden nie verfolgt (das Token geht nur an den Host aus `baseUrl`). Zeitlimit 30 s je Aufruf, Antworten sind begrenzt.

Rechte laut Manifest: Netz leer (der Host kommt aus `baseUrl`; der Server lässt für `repoUrl` genau diesen https-Host samt Port zu, wie bei Gitea), `filesystem: data-dir` (nur `caFile`), Secret `GITLAB_TOKEN`.

## Tests

`pnpm --filter @quine/plugin-scm-gitlab test`: gegen eine gemockte API mit msw, dazu das Laden über den Plugin-Host und `caFile` gegen einen lokalen https-Server mit eigenem Zertifikat (braucht `openssl`, sonst übersprungen). Einen Integrationstest gegen eine echte Instanz gibt es nicht (laut Entscheidung 0041 nur manuell). Stand der Prüfung: `VERIFIED.md`.
