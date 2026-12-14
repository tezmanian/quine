# @quine/plugin-tracker-gitlab-issues

`TrackerProvider` für GitLab Issues (GitLab.com und selbst betriebene Instanzen) über die REST-API v4 (`/api/v4`, eigener schlanker Client auf `fetch`, keine Fremdabhängigkeit). Entscheidung 0041, Baustein C. Abfrage im Takt wie bei GitHub; `parseWebhook` fehlt bewusst. Noch **nicht gegen eine echte Instanz verifiziert** (siehe `VERIFIED.md`).

## Einrichten

1. Token eines eigenen Kontos (oder Projekt-/Gruppen-Token) mit Scope `api` und mindestens der Rolle Reporter im Projekt (zum Setzen von Labels und Schließen besser Developer). Als Secret `GITLAB_TOKEN` ablegen (Server).
2. `plugins.json`: `"@quine/plugin-tracker-gitlab-issues": { "baseUrl": "https://gitlab.com", "approvers": [], "requesters": [], "botLogins": [] }`. Ohne `baseUrl` ist das Plugin nicht eingerichtet (jeder Aufruf meldet es), also standardmäßig aus. Optional `caFile` (PEM, zusätzlich zu den Systemzertifikaten); die TLS-Prüfung ist nie abschaltbar. Bei Installation unter einem Unterverzeichnis darf `baseUrl` einen Pfad haben.
3. Projekt: `trackerPlugin: "@quine/plugin-tracker-gitlab-issues"`, `project: gruppe/projekt` (auch `gruppe/untergruppe/projekt`), `externalId: gruppe/projekt#iid`.

## Was das Plugin tut

| Methode | GitLab |
| --- | --- |
| `listIssues` | `/projects/:id/issues?state=opened&issue_type=issue&labels=…&updated_after=…`, paginiert (`x-next-page`) |
| `comment`, `link` | `POST /issues/:iid/notes`; `link` schreibt `[Titel](url)` mit maskiertem Titel, nur http(s), und die Markierung `<!-- quine:pr -->` |
| `setStatus` | ein einziger `PUT /issues/:iid`: `add_labels` `quine:<status>` (GitLab legt das Label an), `remove_labels` für fremde `quine:`-Labels außer `quine:pause`, `state_event: close` bei `done` und `cancelled` |
| `listComments` | `/issues/:iid/notes`, aufsteigend, System-Notizen ausgelassen, `since` |
| `listLabelEvents` | `/issues/:iid/resource_label_events` (`add`/`remove`; gelöschte Labels entfallen) |
| `listBlockers` | Issue-Links `is_blocked_by` (`/issues/:iid/links`, **nur Premium/Ultimate**) und zusätzlich die Zeile `Blocked by: #12, #15` am Zeilenanfang der Beschreibung (nur Nummern desselben Projekts, höchstens 50, jede per GET geprüft). In Free (Link-Schnittstelle antwortet 403/404/405/501) gilt allein die Zeile. Geschlossen = erledigt (`closeReason: "completed"`) |

Konfiguration: `baseUrl`, `caFile`, `approvers`, `requesters`, `botLogins` (GitLab-Benutzernamen). Die Konten-Bindung (`TICKET_PROVIDERS`) gehört nicht zu Baustein C; `approvers`/`requesters` wirken unabhängig davon sofort (leer = jeder mit Label-Recht).

Fehler sind `TrackerError` mit klarer Meldung; das Token steht nie darin; Weiterleitungen werden nie verfolgt; Zeitlimit 30 s. Rechte laut Manifest: Netz leer (Host aus `baseUrl`; alle Anfragen gehen nur dorthin, TLS-Prüfung immer an; Abweichung von Entscheidung 0011 wie bei `scm-gitlab`, der Plugin-Host erzwingt die Netzliste weiter nicht), `filesystem: data-dir` (nur `caFile`), Secret `GITLAB_TOKEN`. `src/client.ts` ist eine Kopie der Datei in `plugins/scm-gitlab` (auch in `scm-gitea` und `tracker-gitea-issues`); Fehlerkorrekturen gehören in alle Kopien.

## Tests

`pnpm --filter @quine/plugin-tracker-gitlab-issues test`: msw (alle Methoden, Paginierung, Fehler, verschachtelte Gruppen, Blocker aus Links und Textzeile), `caFile` gegen lokalen https-Server, Laden über den Plugin-Host.
