# @quine/plugin-tracker-gitea-issues

`TrackerProvider` für Gitea Issues über die REST-API (`/api/v1`, eigener schlanker Client auf `fetch`). Entscheidung 0041, Baustein A. Forgejo ohne Gewähr (nicht geprüft). Abfrage im Takt wie bei GitHub; `parseWebhook` fehlt bewusst. Noch **nicht gegen eine echte Instanz verifiziert**; der Integrationstest steht in `plugins/scm-gitea/test/integration/` (siehe dort).

## Einrichten

1. Token eines eigenen Kontos mit Issue-Rechten (Scope `write:issue`, zum Lesen von Repo-Daten `read:repository`); Konto mit Schreibrecht auf die Repos. Als Secret `GITEA_TOKEN` ablegen (Server).
2. `plugins.json`: `"@quine/plugin-tracker-gitea-issues": { "baseUrl": "https://git.example.org", "approvers": [], "requesters": [], "botLogins": [] }`. Ohne `baseUrl` ist das Plugin nicht eingerichtet (jeder Aufruf meldet es). Optional `caFile` wie beim SCM-Plugin; die TLS-Prüfung ist nie abschaltbar.
3. Projekt: `trackerPlugin: "@quine/plugin-tracker-gitea-issues"`, `project: owner/name`, `externalId: owner/name#nummer`.

## Was das Plugin tut

| Methode | Gitea |
| --- | --- |
| `listIssues` | `/issues?state=open&type=issues&labels=…&since=…`, paginiert; Pull Requests werden zusätzlich herausgefiltert |
| `comment`, `link` | `POST /issues/{n}/comments`; `link` schreibt `[Titel](url)` mit maskiertem Titel, nur http(s), und die Markierung `<!-- quine:pr -->` |
| `setStatus` | genau ein Label `quine:<status>` (Label wird bei Bedarf angelegt, fremde `quine:`-Labels außer `quine:pause` werden entfernt); `done` und `cancelled` schließen das Issue |
| `listComments` | `/issues/{n}/comments`, `since` |
| `listLabelEvents` | Timeline des Issues (`/issues/{n}/timeline`, Typ `label`; Text `1` = gesetzt) |
| `listBlockers` | Abhängigkeiten des Issues (`/issues/{n}/dependencies`, auch aus anderen Repos). Rückfall (Repo ohne Abhängigkeiten, 404): Zeile `Blocked by: #12, #15` am Zeilenanfang im Ticket-Text, nur Nummern desselben Projekts; beides wird vereinigt. Gitea kennt keinen Schließgrund: ein geschlossenes Ticket gilt als erledigt (`closeReason: "completed"`) |

Konfiguration: `baseUrl`, `caFile`, `approvers`, `requesters`, `botLogins` (Logins nach Gitea-Regeln: Buchstaben, Ziffern, `_`, `.`, `-`; Bedeutung wie beim GitHub-Tracker). Die Konten-Bindung (`TICKET_PROVIDERS`) gehört nicht zu Baustein A.

Fehler sind `TrackerError` mit klarer Meldung; das Token steht nie darin; Weiterleitungen werden nie verfolgt; Zeitlimit 30 s. Rechte laut Manifest: Netz leer (Host aus `baseUrl`; alle Anfragen gehen nur dorthin, TLS-Prüfung immer an, `caFile` nur mit Node-Bordmitteln; es gibt keine `repoUrl`-Prüfung im Server wie beim SCM-Plugin), `filesystem: data-dir` (nur `caFile`), Secret `GITEA_TOKEN`. `src/client.ts` ist eine Kopie der Datei in `plugins/scm-gitea` (Plugins importieren sich nicht gegenseitig); Änderungen immer in beiden.

## Tests

`pnpm --filter @quine/plugin-tracker-gitea-issues test`: msw (alle Methoden, Paginierung, Fehler, `Blocked by:`-Parser), Laden über den Plugin-Host.
