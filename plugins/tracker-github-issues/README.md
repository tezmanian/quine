# @quine/plugin-tracker-github-issues

Ticketsystem **GitHub Issues** (`TrackerProvider`, Kennung `github-issues`, Erweiterungspunkt `tracker`) über Octokit.

## Einrichtung

1. Fein granuliertes Token (Fine-grained personal access token) anlegen, auf die gewünschten Repos beschränkt.
2. Repository-Berechtigung **Issues: Read and write**. „Metadata: Read-only“ kommt automatisch dazu. Mehr ist nicht nötig.
3. Token als Secret `GITHUB_TOKEN` setzen (`QUINE_DATA_DIR/.env`). Das Plugin liest es erst bei einem Aufruf, nie beim Laden.

Rechte laut Manifest: Netzwerk nur `api.github.com`, Secret nur `GITHUB_TOKEN`. Keine Konfiguration.

## Verhalten je Methode

- **`listIssues({ project: "owner/name", label, since? })`**: offene Issues mit diesem Label, seit `since` geändert. Pull Requests (die Issues-API liefert sie mit) werden herausgefiltert. Alle Seiten werden über den `next`-Link geladen. `externalId` ist `owner/name#nummer`.
- **`comment(externalId, body)`**: Kommentar am Issue.
- **`setStatus(externalId, status)`**: Der Status steht als genau ein Label `quine:<status>` (z. B. `quine:planning`) am Issue. Fehlt das Label im Repo, wird es angelegt. Erst wird das Ziel-Label gesetzt, dann werden andere `quine:`-Labels entfernt; fremde Labels bleiben. Wiederholen ist unschädlich. Bei `done` wird das Issue als „completed“ geschlossen, bei `cancelled` als „not planned“. Bei allen anderen Status wird ein geschlossenes Issue **nicht** wieder geöffnet.
- **`link(externalId, url, title)`**: Kommentar `[Titel](url)` (Titel für Markdown maskiert; nur `http`/`https`), gedacht für den Pull Request.
- **`parseWebhook`**: noch nicht umgesetzt, folgt in Phase 2.

## Fehler

Alle Fehler sind `TrackerError` mit deutscher Meldung. Das Token steht in keiner Meldung.

- **401**: Token ungültig oder abgelaufen.
- **403**: Berechtigung „Issues: Read and write“ fehlt oder das Limit der API ist erreicht.
- **404**: Repo oder Issue nicht gefunden, oder das Token hat keinen Zugriff (GitHub meldet fehlende Rechte auf private Repos oft als 404).
- Netzfehler: „API nicht erreichbar“. Jeder Aufruf hat ein Zeitlimit von 30 s.

## Tests

`pnpm --filter @quine/plugin-tracker-github-issues test` (msw als gemockte API).
