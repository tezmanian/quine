# Gitea-Integrationstest in der CI (Entscheidung 0041, Baustein A)

`plugins/scm-gitea/test/integration/gitea.integration.test.ts` läuft nur, wenn `QUINE_TEST_GITEA` und `QUINE_TEST_GITEA_TOKEN` gesetzt sind; sonst wird er übersprungen. `.github/workflows` ändert der Agent nicht. Gewünscht ist eine Ergänzung durch den Betreiber:

- **Service-Container** `gitea/gitea:<feste Version>` (Rootless und SQLite genügen), Port 3000, Umgebung: `GITEA__security__INSTALL_LOCK=true`, `GITEA__database__DB_TYPE=sqlite3`, `GITEA__server__ROOT_URL=http://localhost:3000/`, `GITEA__actions__ENABLED=true`.
- **Schritt davor**: warten, bis `GET /api/healthz` antwortet; dann Admin und Token anlegen (im Container als Benutzer `git`):
  `gitea admin user create --admin --username quine-it --password <zufällig, als Schritt-Variable> --email quine-it@example.invalid --must-change-password=false`
  `gitea admin user generate-access-token --username quine-it --token-name it --scopes all --raw`
  Das Token nur in die Umgebung des Testschritts schreiben (`::add-mask::`), nie ausgeben.
- **Testschritt**: `QUINE_TEST_GITEA=http://localhost:3000 QUINE_TEST_GITEA_TOKEN=<Token> pnpm --filter @quine/plugin-scm-gitea test`. Git muss im Runner liegen (ist bei `ubuntu-latest` der Fall).
- Die Gitea-Version vorher festlegen und in `plugins/scm-gitea/VERIFIED.md` eintragen. Ein Fehlschlag sollte zunächst nicht blockieren (`continue-on-error`), bis ein erster grüner Lauf vorliegt.
