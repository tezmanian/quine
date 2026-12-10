# Vorschlag: zweiter CI-Lauf mit anderer Zeitzone für apps/web

Die Web-Tests setzen `TZ=UTC` jetzt selbst (`apps/web/test/setup/timezone.ts`). Ein Lauf mit
`TZ=Europe/Berlin` in der CI würde das nur noch bestätigen, nicht mehr Fehler finden. Falls
gewünscht, in `.github/workflows/ci.yml` (darf der Agent nicht ändern) einen Schritt ergänzen:

    - run: TZ=America/New_York pnpm --filter @quine/web test

Hinweis: Der Test `test/timezone.test.ts` sichert ab, dass die Setup-Datei greift.
