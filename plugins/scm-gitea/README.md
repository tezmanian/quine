# @quine/plugin-scm-gitea

`ScmProvider` für Gitea über die REST-API (`/api/v1`, eigener schlanker Client auf `fetch`, keine Fremdabhängigkeit). Entscheidung 0041, Baustein A. Forgejo spricht dieselbe API, wird aber **ohne Gewähr** unterstützt (nicht geprüft). Zielversion: die jeweils aktuelle stabile Gitea-Version; die Actions-Schnittstellen (Läufe, Logs, Neustart) gibt es erst in neueren Versionen, ohne sie entfallen die betreffenden Funktionen mit klarer Meldung.

Ticketsystem und Code-Hoster sind frei kombinierbar; das Gegenstück ist `@quine/plugin-tracker-gitea-issues`.

## Einrichten

1. Auf der Instanz ein **Token** für ein eigenes Konto (Bot) anlegen (Einstellungen → Anwendungen). Mindestrechte: Repository **Lesen und Schreiben** (`write:repository`), Issue **Lesen und Schreiben** (`write:issue`) für Kommentare am PR. Das Konto braucht Schreibrecht auf die Repos. Zum Prüfen der Review-Konten genügt `read:repository`, das Konto muss dafür Schreibrecht haben (Details: `docs/betrieb.md`).
2. Als Secret ablegen: `GITEA_TOKEN=<Token>` in `<QUINE_DATA_DIR>/.env` des Servers **und** des Workers oder als Umgebungsvariable. Das Token gelangt nie in die Sandbox.
3. In `<QUINE_DATA_DIR>/plugins.json` eintragen (ohne diesen Eintrag ist das Plugin nicht eingerichtet; jeder Aufruf meldet „baseUrl fehlt“): `"@quine/plugin-scm-gitea": { "baseUrl": "https://git.example.org" }`. Optional `"caFile": "/data/ca.pem"` für eine selbst betriebene Instanz mit eigener Zertifizierungsstelle (PEM, zusätzlich zu den Systemzertifikaten; **die TLS-Prüfung ist nie abschaltbar**). Eine Instanz je Plugin.
4. Die Adresse (nur Host) in `QUINE_NETWORK_EXTRA` des Workers eintragen, damit die Sandbox klonen und pushen kann; die API ruft nur der Server.
5. Beim Anlegen eines Projekts: `scmPlugin: "@quine/plugin-scm-gitea"` (Kurzname `gitea`), `repoUrl: "https://git.example.org/<owner>/<repo>"`. Schema, Host und Port müssen zu `baseUrl` passen; ein Pfadanteil in `baseUrl` (Gitea unter `/gitea`) wird unterstützt.

**Wichtig – CI startet beim Push.** Gitea Actions läuft schon beim Push auf einen Branch, auch auf den Branch von Quine. CI-Geheimnisse deshalb nur für geschützte Branches freigeben; Quine-Branches (`quine/*`, `quine-wip/*`) sind nicht geschützt. Das Plugin kann das nicht prüfen. Siehe `docs/betrieb.md`.

## Was das Plugin tut

| Methode | Gitea |
| --- | --- |
| `cloneUrl` | `<baseUrl>/<owner>/<repo>.git`, nie mit Zugangsdaten |
| `gitAuth` | `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.<baseUrl>/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`; nur für einen Git-Prozess, nie in einer URL |
| `openPullRequest` | `POST /pulls`; gibt es für den Branch schon einen offenen PR (Gitea: 409, je Version 422), wird er gesucht und zurückgegeben |
| `getPullRequest` | `open`, `closed`, `merged`; `mergeable` nur bei offenen PRs |
| `comment` | `POST /issues/{n}/comments` |
| `getChecks`, `getCommitChecks` | Commit-Status des Kopfes (`/commits/{sha}/status`, je Kontext der neueste; Gitea Actions setzt je Job einen). Gibt es keinen, kommen die Actions-Läufe (`/actions/runs?head_sha=`), wo die Version sie kennt. Ids: `status:<lauf-nummer>:<job>:<sha>` (zeigt der Status auf einen Actions-Job; die Lauf-Nummer ist der Index aus der Web-Adresse, nicht die API-ID; das ältere Format ohne SHA gilt als API-ID), `status:<sha>:<id>` (anderer Status), `run:<id>` |
| `getCheckLog` | Log der Jobs eines Laufs (`/actions/runs/{id}/jobs`, `/actions/jobs/{id}/logs`): bei `run:` alle fehlgeschlagenen, bei `status:` der Job mit dem Index; die API-Lauf-ID wird dafür über `/actions/runs?head_sha=<sha>` aufgelöst (Abgleich über `run_number` bzw. `index_in_repo`, ersatzweise der einzige Lauf zur SHA; sonst klare Meldung statt eines falschen Logs). Nur das Ende bis `maxBytes`, ohne ANSI, ohne Token. Ohne Log-Schnittstelle: klare Meldung |
| `rerunFailedChecks` | fehlgeschlagene Actions-Läufe zum Kopf per `POST /actions/runs/{id}/rerun`; ohne die Schnittstelle: klare Meldung |
| `listReviewFeedback` | Reviews, Zeilen-Kommentare, Kommentare der Unterhaltung; nur vom Eigentümer des Repos und Konten mit Schreibrecht (`/collaborators/{login}/permission`; Gitea kennt kein `author_association`) |
| `mergePullRequest` | prüft den Kopf, dann `POST /pulls/{n}/merge` mit `Do: squash` und `head_commit_id`; Merge-Commit aus dem PR danach |
| `listPullRequestFiles` | `/pulls/{n}/files`, höchstens 3000 Pfade |
| `deleteBranch`, `listBranches` | nur `quine-wip/*`; idempotent; höchstens 1000 |
| `getBranchHead`, `compareToBase` | Zusatz außerhalb des SDK wie beim GitHub-Plugin (`/branches/{b}`, `/compare/{a}...{b}`, Status aus beiden Richtungen) |

Nicht vorhanden (bewusst): `commitsBehindBase`, `staleness`, `getPullRequestDiff` (Zusatzmethoden des GitHub-Plugins, siehe Baustein D). Der Server fällt dann auf das einfache Verhalten zurück.

Fehler sind `ScmError` mit klarer Meldung (Status, Text von Gitea, Hinweis bei 401/403/404). **Das Token steht nie in einer Meldung.** Weiterleitungen werden nie verfolgt (das Token geht nur an den Host aus `baseUrl`). Zeitlimit 30 s je Aufruf, Antworten sind begrenzt.

Rechte laut Manifest: Netz leer (der Host kommt aus `baseUrl`; der Server lässt für `repoUrl` genau diesen https-Host samt Port zu, siehe `inbox/2026-12-13-gitea-netzfreigabe-baseurl.md`). `caFile` ist nur mit Node-Bordmitteln (`https.Agent`/undici) umgesetzt, ohne Zusatzpaket und ohne Abschalten der TLS-Prüfung, `filesystem: data-dir` (nur `caFile`), Secret `GITEA_TOKEN`. Abfrage im Takt wie bei GitHub, keine Webhooks.

## Tests

- `pnpm --filter @quine/plugin-scm-gitea test`: gegen eine gemockte API mit msw, dazu das Laden über den Plugin-Host und `caFile` gegen einen lokalen https-Server mit eigenem Zertifikat (braucht `openssl`, sonst übersprungen).
- **Integrationstest** `test/integration/gitea.integration.test.ts` gegen eine echte Instanz (beide Gitea-Plugins). Er läuft **nur**, wenn `QUINE_TEST_GITEA` (Basis-Adresse) und `QUINE_TEST_GITEA_TOKEN` gesetzt sind, sonst wird er übersprungen. Der Test startet nichts und ruft kein Docker auf; die Instanz kommt von außen:

```sh
docker run -d --name gitea-it -p 3000:3000 \
  -e GITEA__security__INSTALL_LOCK=true -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL=http://localhost:3000/ -e GITEA__actions__ENABLED=true \
  gitea/gitea:<version>
docker exec -u git gitea-it gitea admin user create --admin --username quine-it \
  --password "<Passwort wählen>" --email quine-it@example.invalid --must-change-password=false
export QUINE_TEST_GITEA=http://localhost:3000
export QUINE_TEST_GITEA_TOKEN=$(docker exec -u git gitea-it gitea admin user generate-access-token \
  --username quine-it --token-name it --scopes all --raw)
pnpm --filter @quine/plugin-scm-gitea test
```

Der Test legt ein eigenes Repo an (`quine-it-<zeit>`), pusht über `gitAuth`, öffnet und mergt (Squash) einen PR, prüft Branches und die Tracker-Methoden und löscht das Repo am Ende. Für eine Instanz mit eigener CA zusätzlich `QUINE_TEST_GITEA_CA=<pfad>`. Die CI-Ergänzung macht der Betreiber (`inbox/2026-12-13-gitea-integrationstest-ci.md`). Stand der Prüfung: `VERIFIED.md`.
