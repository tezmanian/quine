# @quine/plugin-tracker-github-issues

Ticketsystem **GitHub Issues** (`TrackerProvider`, Kennung `github-issues`, Erweiterungspunkt `tracker`) über Octokit.

## Einrichtung

1. Fein granuliertes Token (Fine-grained personal access token) anlegen, auf die gewünschten Repos beschränkt.
2. Repository-Berechtigung **Issues: Read and write**. „Metadata: Read-only“ kommt automatisch dazu. Mehr ist nicht nötig.
3. Token als Secret `GITHUB_TOKEN` setzen (`QUINE_DATA_DIR/.env`). Das Plugin liest es erst bei einem Aufruf, nie beim Laden.

Rechte laut Manifest: Netzwerk nur `api.github.com`, Secret nur `GITHUB_TOKEN`. Konfiguration: `approvers` und `requesters` (siehe unten).

## Verhalten je Methode

- **`listIssues({ project: "owner/name", label, since? })`**: offene Issues mit diesem Label, seit `since` geändert. Pull Requests (die Issues-API liefert sie mit) werden herausgefiltert. Alle Seiten werden über den `next`-Link geladen. `externalId` ist `owner/name#nummer`.
- **`comment(externalId, body)`**: Kommentar am Issue.
- **`setStatus(externalId, status)`**: Der Status steht als genau ein Label `quine:<status>` (z. B. `quine:planning`) am Issue. Fehlt das Label im Repo, wird es angelegt. Erst wird das Ziel-Label gesetzt, dann werden andere `quine:`-Labels entfernt; fremde Labels bleiben. Wiederholen ist unschädlich. Bei `done` wird das Issue als „completed“ geschlossen, bei `cancelled` als „not planned“. Bei allen anderen Status wird ein geschlossenes Issue **nicht** wieder geöffnet.
- **`link(externalId, url, title)`**: Kommentar `[Titel](url)` (Titel für Markdown maskiert; nur `http`/`https`), gedacht für den Pull Request, mit der unsichtbaren Markierung `<!-- quine:pr -->` am Ende (die Aufgabe kennt `link` nicht, daher ohne `task=`).
- **`listComments(externalId, { since? })`**: Kommentare des Issues (älteste zuerst, alle Seiten), seit `since` erstellt. Für Ablehnungsgründe.
- **`listLabelEvents(externalId, { since? })`**: Wer hat wann welches Label gesetzt (`added`) oder entfernt (`removed`); nur die GitHub-Ereignisse `labeled`/`unlabeled`. Die Ereignis-API kennt kein `since`, es wird im Plugin gefiltert. Für die Freigabe per Label.
- **`listBlockers(externalId)`**: Tickets, die dieses Ticket blockieren („blocked by“, `GET /repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by`). Alle Seiten werden geladen (`per_page: 100`), Zeitlimit und Fehler wie bei den anderen Methoden. Je Blocker kommen `externalId` (`owner/name#nummer`, aus `repository_url` und `number`, auch für **andere Repos**) und `closed` (aus `state`); bei geschlossenen Blockern zusätzlich `closeReason` aus `state_reason` (`completed` oder `not_planned`, Entscheidung 0028; jeder andere Wert wie `reopened`, fehlend oder unbekannt lässt das Feld weg, das Ticket gilt dann nicht als erledigt). Es genügt das Token-Recht **Issues: Read**; für Blocker in anderen Repos muss das Token auch dort lesen dürfen. Der Server nutzt das für Reihenfolge und Abhängigkeiten (Entscheidung 0020). Eine ungültige `externalId` oder eine Antwort mit unbrauchbarer `repository_url` (auch ein fremder Host) ergibt einen `TrackerError`. Die Dependencies-API von GitHub ist noch jung; auf GitHub Enterprise kann sie fehlen (dann HTTP 404).
- **`parseWebhook`**: noch nicht umgesetzt, folgt in Phase 2.

## Priorität per Label

Labels **`quine-prio:0`** bis **`quine-prio:3`** am Issue setzen die Priorität der Aufgabe (0 = höchste). Ohne Label gilt 1; sind mehrere gesetzt, gilt die kleinste Zahl; andere Werte (`quine-prio:4`, `quine-prio:x`) werden ignoriert. Das Präfix ist bewusst **nicht** `quine:`: `setStatus` entfernt alle anderen `quine:`-Labels und würde die Priorität bei jedem Statuswechsel löschen. Quine legt diese Labels nicht an. Die Priorität wird nur bis zum Start des Laufs übernommen.

## Freigabe und Ablehnung per Label

Wartet eine Aufgabe auf Freigabe, schreibt Quine den Plan als Kommentar ins Issue. Dort entscheidet man mit Labels:

- **`quine:freigeben`** setzen: Plan freigeben.
- **Ablehnen**: erst einen Kommentar mit dem Grund schreiben, dann das Label **`quine:ablehnen`** setzen. Ohne Grund-Kommentar passiert nichts außer einem Hinweis, das Label wird entfernt.

Regeln: Es zählt nur ein Label, das **nach** dem Plan-Kommentar gesetzt wurde. Sind beide gesetzt, zählt das jüngere. Quine entfernt das Label nach der Entscheidung (oder wenn es nicht gilt). Quine selbst setzt diese beiden Labels nie; Quine schreibt mit dem Konto des Token-Inhabers, die Sicherheit hängt daran.

**Rechte:** Labels setzen kann man auf GitHub ab **Triage-Rechten** am Repo. Das Token braucht dafür nichts Zusätzliches (Issues: Read and write reicht; zum Lesen von Kommentaren und Ereignissen genügt „Issues: Read“).

### Konten in Quine und die Listen

Hat ein Login aus dem Ticket ein Konto in Quine (auth-Plugin, GitHub-Identität mit diesem Login, Groß-/Kleinschreibung egal), gelten die Rechte dieses Benutzers im Projekt statt der Listen: Freigabe und Ablehnung `plan.approve`, das Annahme-Label `task.create`, Antworten `task.answer`, `quine:pause` und `quine:neustart` `task.manage`. Gesperrte Benutzer dürfen nichts. `approvers` und `requesters` sind der **Rückfall für Logins ohne Konto**. Das Plugin selbst kennt keine Benutzer; die Prüfung macht der Server.

### Konfiguration `approvers`

```json
{ "approvers": ["alice", "bob"] }
```

Liste von GitHub-Logins (Groß-/Kleinschreibung egal), Standard **leer**. **Leer heißt: jeder mit Triage-Recht darf per Label freigeben.** Ist die Liste gesetzt, zählen nur diese Logins; bei anderen kommentiert Quine einmal „@login darf nicht freigeben“ und entfernt das Label. Ein ungültiger Wert wird beim Laden abgelehnt. Der Server liest die Liste aus der geladenen Konfiguration dieses Plugins; ist sie dort ungültig, darf niemand per Label freigeben.

`approvers` gilt auch für PR-Reviews: Ein Review „Changes requested“ am PR von Quine löst nur dann einen Änderungswunsch aus, wenn der Autor in der Liste steht (bei leerer Liste: jeder, den das GitHub-SCM-Plugin durchlässt, also OWNER, MEMBER oder COLLABORATOR). Projekte ohne dieses Tracker-Plugin übernehmen keine Änderungswünsche aus Reviews.

## Wer Quine Aufgaben geben darf

### Konfiguration `requesters`

```json
{ "requesters": ["alice", "bob"] }
```

Liste von GitHub-Logins (Groß-/Kleinschreibung egal, gleiche Prüfung wie `approvers`), Standard **leer**. **Leer heißt: jeder mit Label-Recht (Triage) kann Quine eine Aufgabe geben**, wie bisher. Ist die Liste gesetzt, nimmt der Server ein **neues** Issue nur an, wenn das jüngste Ereignis „Label gesetzt“ des Annahme-Labels (`intakeLabel`) von einem Login aus der Liste stammt. Das gilt auch für Labels, die schon beim Anlegen des Issues gesetzt wurden.

- Bei anderen Logins kommentiert Quine einmal je Issue und Login „@login darf Quine keine Aufgaben geben.“. Es entsteht keine Aufgabe, das Label bleibt stehen. Setzt später ein Berechtigter das Label neu, wird das Issue angenommen.
- Ist das Ereignis noch nicht abrufbar (die Ereignis-API von GitHub hinkt manchmal hinterher), wird nichts angelegt; der nächste Durchlauf versucht es erneut.
- Bereits angelegte Aufgaben sind nicht betroffen.
- Neuannahme: Wird das Annahme-Label nach dem Ende einer `failed`/`cancelled`-Aufgabe neu gesetzt, legt Quine eine neue Aufgabe zum selben Issue an (die alte bleibt im Verlauf, das Ticket bekommt einen Kommentar mit Verweis). Auch dafür gilt `requesters` (Kommentar bei Abweisung je Login und Ereignis).
- Ein ungültiger Wert wird beim Laden abgelehnt; ist die Liste beim Server ungültig, darf niemand.
- Grenze: Geprüft wird nur, wer das Label zuletzt gesetzt hat. Quine schreibt mit dem Konto des Token-Inhabers; wer das Label per Automatisierung mit dem Konto eines Berechtigten setzen kann, umgeht die Liste.

Mit der Benutzerverwaltung (Entscheidung 0017) wird das später an Rollen gekoppelt.

Die Liste gilt zusätzlich für Antworten auf Rückfragen im Ticket (siehe unten).

### Rückfragen im Ticket: `requesters` und `botLogins` (Rückfragen, Entscheidung 0034)

```json
{ "requesters": ["carol"], "botLogins": ["ci-helper"] }
```

Antworten auf Rückfragen von Quine im Ticket (`1: …`, freier Text, `/quine weiter`, `/quine abbrechen`) zählen nur von Logins aus `requesters` und `approvers` zusammen (anders als bei Aufgaben bedeutet „leer“ hier nicht „jeder“). **Sind beide leer, antwortet im Ticket niemand** (nur die Web-UI); das ist Absicht (fail closed). Kommentare von Quine selbst, mit Quine-Markierung und von Bot-Konten zählen nie, auch wenn das Konto in einer der Listen steht: Logins auf `[bot]` und die in `botLogins` gelten als Bot.

## Fehler

Alle Fehler sind `TrackerError` mit deutscher Meldung. Das Token steht in keiner Meldung.

- **401**: Token ungültig oder abgelaufen.
- **403**: Berechtigung „Issues: Read and write“ (zum Lesen „Issues: Read“) fehlt oder das Limit der API ist erreicht.
- **404**: Repo oder Issue nicht gefunden, oder das Token hat keinen Zugriff (GitHub meldet fehlende Rechte auf private Repos oft als 404).
- Netzfehler: „API nicht erreichbar“. Jeder Aufruf hat ein Zeitlimit von 30 s.

## Tests

`pnpm --filter @quine/plugin-tracker-github-issues test` (msw als gemockte API).

## Neustart per Label

Bei einer Aufgabe in `failed` oder `cancelled` schreibt Quine einmal je Ende „Neu starten mit dem Label `quine:neustart`“ ins Issue. Das Label **`quine:neustart`** startet die Aufgabe wie „Erneut versuchen“ in der Web-UI (aus `cancelled` immer mit neuem Plan). Es zählt nur ein Label, das **nach** dem Ende gesetzt wurde; es gelten dieselben `approvers` wie oben (sonst ein Hinweis „darf nicht neu starten“). Ein Kommentar desselben Logins nach dem Ende wird als „Hinweis beim Neustart“ an den Text der Aufgabe gehängt. Danach entfernt Quine das Label. Das Issue braucht weiterhin das Annahme-Label des Projekts (`quine`), sonst fragt Quine es nicht ab.
