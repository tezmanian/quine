# SPEC: Quine

Stand: 2026-12-05 · Phase 0

## Zweck

Die Quine baut aus Chat-Eingaben, Tickets und bestehender Software lauffähige Projekte. Sie nutzt die Abos des Betreibers über die offiziellen Agent-CLIs und beliebige Coding-Agents. Ziel ist Self-Hosting: Die Factory entwickelt ihr eigenes Repo weiter und kann sich aus dieser Spezifikation neu aufbauen.

## Feste Regeln

1. **Abo statt API-Key.** Agents laufen als offizielle, unveränderte CLIs (`claude`, `codex`, ACP-Agents) als Kindprozess. Die Factory speichert keine Zugangsdaten der Anbieter.
2. **Alles Austauschbare ist ein Plugin.** Erweiterungspunkte und Interfaces stehen in `packages/plugin-sdk/src/index.ts`. Diese Datei wird ohne menschliche Freigabe nicht geändert.
3. **Erst Nachweise, dann Code.** Analysen erzeugen `EvidenceRecord`s (Konfidenz, Abdeckung, Grenzen).
4. **Clean Room als Standard.** Tiefe Analyse nur für eigene Software, je Projekt freigeschaltet.
5. **Mensch an den Toren.** Plan-Freigabe (außer Autopilot) und Merge immer durch einen Menschen.
6. **Nur der Server schreibt in die Datenbank.** Worker melden Ergebnisse über die API.

## Scope Phase 1 (Bootstrap mit Craft Anything)

| Paket | Inhalt | Fertig, wenn |
| --- | --- | --- |
| `packages/core` | Plugin-Host: lädt `quine-plugin.json`, prüft Rechte, validiert Konfiguration gegen `configSchema`; Event-Bus; Workflow-Engine (Zustände aus `TaskStatus`) | Unit-Tests für Laden, Rechteprüfung, Zustandsübergänge |
| `plugins/storage-sqlite` | `StorageProvider` mit SQLite (WAL), Drizzle, Job-Tabelle mit atomarem `claim` | Tests für alle Repos und parallele `claim`-Aufrufe |
| `plugins/agent-claude-code` | `AgentAdapter` über `claude -p --output-format stream-json`, MCP-Konfiguration, Freigabe-Werkzeug | Test mit aufgezeichnetem Stream; ein echter Lauf manuell dokumentiert |
| `plugins/sandbox-docker` | `SandboxProvider` mit Docker, Git-Worktree je Lauf, Netz-Allowlist, CLI-Anmeldeordner nur lesend | Integrationstest: create, exec, destroy |
| `plugins/auth-github` | `AuthProvider` für die Anmeldung mit GitHub (OAuth App, `state` und PKCE; `subject` = numerische ID; Scope `read:org` nur mit `allowedGroups`; Token wird verworfen) | Tests gegen gemockte API (msw); echter Login manuell in `VERIFIED.md` |
| `plugins/scm-github` | `ScmProvider` für GitHub über Octokit (Token mit minimalen Rechten, Git-Zugangsdaten nur als Umgebung eines Prozesses) | Tests gegen gemockte API (msw); ein echter Lauf (`try-pr`) manuell dokumentiert |
| `apps/server` | REST + WebSocket (Port 3001; Ticket und Ursprungsprüfung für den Browser), Verlauf der Lauf-Ereignisse, Änderungswünsche, Scheduler (Job-Tabelle, `maxParallelRuns`, Abo-Limits), Plugin-Konfiguration, Ticket-Annahme aus GitHub Issues (Abfrage nach Zeitplan, Rückmeldung an das Issue), Aufbewahrung der Patches gescheiterter Läufe, Einstellungen der Web-UI (`settings.json`) | API-Tests |
| `apps/worker` | Holt Jobs über die API, startet Sandbox + Agent, streamt `AgentEvent`s zurück; committet und pusht nach einem Build den Branch `quine/<taskId>`; sichert die Änderungen eines gescheiterten Builds als Patch (Entscheidung 0019); sichert den Stand laufender Builds regelmäßig auf `quine-wip/<taskId>` und macht beim nächsten Lauf damit weiter (Entscheidung 0019, Baustein C); holt die Einstellungen der Web-UI (gleichzeitige Jobs, Zeitlimit, Sicherung) und setzt das Zeitlimit selbst durch | End-to-End-Test mit Fake-Agent und echtem lokalem Git-Remote |
| `apps/cli` | `pnpm quine`: Start von Server, Worker und Web-UI aus dem Build mit gemeinsamer Ausgabe; `doctor`; Abnahmeskript | Unit-Tests, Abnahme durch den Betreiber |
| `apps/web` | Next.js 16 (App Router, Port 3000): Projekte, Chat, Board, Aufgabe mit Plan-Freigabe, Live-Log und geänderten Dateien, Patch gescheiterter Läufe (Download, Löschen), Plugins mit Konfigurationsformular, Einstellungen (Worker und Agent, Sicherung); Zugriff auf den Server nur über den Next.js-Server (Diff: der Pull Request) | Unit-Tests der Logik, Playwright-Smoke-Test |

**Tor Phase 1:** Eine Chat-Aufgabe in einem Test-Repo führt zu einem Pull Request mit grünen Tests. Quine lässt sich auf einem frischen Rechner (Windows oder Linux) nach `docs/INSTALL.md` installieren und mit `pnpm quine` starten (`pnpm quine doctor` prüft die Einrichtung); der Durchlauf von der Chat-Aufgabe bis zum gemergten Pull Request wird mit `pnpm e2e:phase1` abgenommen (`docs/phase-1-abnahme.md`).

Nach dem Build öffnet der Server den Pull Request (Aufgabe `in-review`, PR-Link an Aufgabe und Lauf). In Phase 1 fragt er offene PRs regelmäßig ab (`QUINE_PR_POLL_MS`): gemergt → `done`, ohne Merge geschlossen → `cancelled`. Projekte dürfen nur Repos auf den Hosts ihres SCM-Plugins nennen.

## Gescheiterte Builds: Patch statt verlorener Arbeit

Scheitert ein Build, nachdem die Sandbox angelegt wurde (Agent, Zeitlimit, Commit, Push, Pull Request, Beenden des Workers), geht seine Arbeit nicht mit der Sandbox verloren: Der Worker sichert die Änderungen im Klon als Patch (ohne `.quine/`, höchstens `QUINE_PATCH_MAX_BYTES`, 20 MiB; ein Patch mit bekannten Secret-Werten wird verworfen) und lädt ihn beim Server hoch. Der Server hebt ihn pro Lauf auf, bis ihn jemand in der Web-UI löscht; dort gibt es beim gescheiterten Lauf den Download, das Löschen und eine kurze Anleitung (`git am` / `git apply`). Bricht der Mensch die Aufgabe ab, entsteht kein Patch. Ein neuer Versuch desselben Laufs überschreibt den Patch. Verbindlich: [Entscheidung 0019](docs/decisions/0019-einstellungen-und-sicherung-von-laeufen.md), Baustein A.

## Zwischenstände sichern und weitermachen

Die Sandbox verschwindet nach jedem Job; damit die Arbeit eines langen Builds nicht verloren geht, sichert der Worker den Stand regelmäßig im Repo des Projekts (Entscheidung 0019, Baustein C).

- **Sichern:** Alle `snapshot.intervalMs` (Standard 10 Minuten, 0 = aus, auch je Projekt) legt der Worker einen Commit des ganzen Arbeitsstands an (ohne `.quine/`; der Klon des Agents bleibt unberührt) und pusht ihn mit `--force-with-lease` auf den Branch `quine-wip/<taskId>`. Das geschieht nur, wenn sich seit der letzten Sicherung etwas geändert hat, und nie gleichzeitig mit einem anderen Git-Befehl des Workers. Den Commit-Elternteil bildet der Startstand des Klons. Force-Push und Löschen gibt es **nur** auf `quine-wip/*`; für alle anderen Branches bleibt es bei „kein Force“ (Entscheidung 0011).
- **Grenzen:** Ein Stand größer als `QUINE_PATCH_MAX_BYTES` oder mit einem bekannten Secret-Wert wird nicht gesichert (Ereignis im Lauf). Eine fehlgeschlagene Sicherung (Netz, Rechte, abgelehntes Lease, geänderte Git-Konfiguration im Klon) bricht nichts ab: Der Agent läuft weiter, die Meldung steht einmal je Art im Lauf. Wird das Lease abgelehnt (anderer Stand auf dem Branch), sichert dieser Lauf nicht mehr und erzwingt nichts.
- **Weitermachen:** Gibt es beim nächsten `build`-Lauf derselben Aufgabe einen Branch `quine-wip/<taskId>`, übernimmt der Worker dessen Änderungen als nicht committete Änderungen in den neuen Klon (nur die Änderungen des früheren Laufs gegenüber seinem Startstand; was inzwischen auf dem Standard-Branch dazukam, bleibt). Der Agent bekommt den Hinweis: „Ein früherer Lauf hat bereits gearbeitet; die Änderungen liegen im Arbeitsordner. Prüfe den Stand und mach weiter.“ Passt der Stand nicht mehr auf den Klon, bleibt der Arbeitsordner unverändert, der Branch bleibt stehen, und die Sicherung ist für diesen Lauf aus.
- **Aufräumen:** Nach erfolgreichem Build (PR geöffnet) und beim Abbruch der Aufgabe löscht der Worker den Branch. Ein gescheiterter Lauf lässt ihn bewusst stehen, damit der nächste Versuch weitermacht. Wird eine Aufgabe ohne laufenden Job abgebrochen oder ein PR ohne Worker geschlossen, löscht niemand den Branch (siehe `inbox/2026-12-07-sicherung-c-offene-punkte.md`).
- **Letzte Sicherung:** Scheitert ein Build, sichert der Worker vor dem Entfernen der Sandbox noch einmal (beim Beenden des Workers zusammen mit dem Patch höchstens 30 s). Der Patch gescheiterter Builds bleibt wie bisher.
- **Betrieb:** Das Git-Token braucht Schreibrecht auf Inhalte; Branch-Schutzregeln dürfen Force-Push und Löschen auf `quine-wip/*` nicht verbieten (siehe `docs/betrieb.md`).

## Einstellungen in der Web-UI

Der Menüpunkt „Einstellungen“ der Web-UI (Entscheidung 0019, Baustein B) stellt Betriebswerte ein, ohne `.env` oder `worker-plugins.json` zu bearbeiten und ohne Neustart. Er ist in Abschnitte gegliedert (heute „Worker und Agent“ und „Sicherung“; weitere kommen später dazu). Der Schutz ist wie bei der übrigen Web-UI; der Server erlaubt das Ändern der Einstellungen bei aktivem auth-Plugin nur der Rolle `admin` (siehe „Benutzer, Anmeldung und Rollen“), die Web-UI zeigt Rollen erst mit Teil 4 von Entscheidung 0017.

| Schlüssel | Bedeutung | Werte | Standard |
| --- | --- | --- | --- |
| `worker.concurrency` | gleichzeitige Jobs je Worker | ganze Zahl 1 bis 8 | `QUINE_WORKER_CONCURRENCY`, sonst 1 |
| `agent.timeoutMs` | Zeitlimit eines Agent-Laufs | mindestens 1 Minute | `timeoutMs` in `worker-plugins.json`, sonst 2 Stunden |
| `snapshot.intervalMs` | Abstand der Zwischensicherung, 0 = aus; auch je Projekt | ≥ 0 | 10 Minuten |

- **Vorrang:** Wert aus der UI vor der Umgebung bzw. Datei des Workers vor dem Standard. Gespeichert wird nur, was in der UI gesetzt wurde; „Zurücksetzen“ (oder ein leeres Feld) nimmt den Wert zurück. Den wirksamen Wert bildet der Worker, weil nur er seine Umgebung und `worker-plugins.json` kennt; er meldet ihn dem Server, und die UI zeigt je Wert „in der UI gesetzt“ oder „wirksam beim Worker: <Wert> (<Quelle>)“, sonst „kein Worker gemeldet“.
- **Wirkung ohne Neustart:** Der Worker fragt alle 60 Sekunden und vor jedem Abholen eines Jobs. `worker.concurrency` gilt sofort für neue Jobs; laufende Jobs werden nie abgebrochen. `agent.timeoutMs` gilt ab dem nächsten Lauf.
- **Zeitlimit:** Es zählt ab dem Start des Agents. Nach Ablauf bricht der Worker den Lauf ab (`adapter.cancel`) und meldet ihn als gescheitert: „Zeitlimit erreicht (<Minuten> min, Einstellung agent.timeoutMs)“. Das gilt für jeden Agent. `timeoutMs` des Agent-Plugins bleibt die harte Obergrenze (bei `agent-claude-code` jetzt 4 Stunden); liegt die Einstellung darüber, warnt die UI. Pro Lauf gibt es genau eine Abbruchmeldung, auch wenn Obergrenze und Zeitlimit zusammenfallen.
- **Sicherung:** `snapshot.intervalMs` bestimmt den Abstand der Zwischensicherung (siehe „Zwischenstände sichern und weitermachen“); der Worker liest ihn bei jedem Durchlauf neu, Änderungen wirken ohne Neustart.

## Benutzer, Anmeldung und Rollen

Verbindlich: [Entscheidung 0017](docs/decisions/0017-anmeldung-und-server-betrieb.md), Abschnitt 2 (Server und SDK). Der Server verwaltet Benutzer, Sitzungen und Rechte selbst; ein Plugin des Erweiterungspunkts `auth` bestätigt nur, **wer** jemand ist (`ExternalIdentity`). Die Anbieter (GitHub, später lokal und OIDC) folgen als eigene Plugins; die Web-UI (Login-Seite, Benutzermenü, Verwaltung unter `/admin/users`) ist Teil 4.

- **Aktiv** ist ein auth-Plugin nur, wenn alle Secrets aus seinem Manifest gesetzt sind (bei `auth-github`: `GITHUB_OAUTH_CLIENT_ID` und `GITHUB_OAUTH_CLIENT_SECRET`). Ein Plugin, das nur im Ordner `plugins/` liegt, schaltet nichts ein; der Server meldet es beim Start als „geladen, aber nicht aktiv“.
- **Ohne aktives auth-Plugin bleibt alles wie bisher:** `QUINE_UI_TOKEN` (Bearer) und `QUINE_WEB_PASSWORD` der Web-UI; jeder Aufruf gilt als `system` (Rolle `admin`).
- **Mit aktivem auth-Plugin** prüft der Server bei jedem Aufruf Sitzung und Rolle. Die Web-UI schickt das UI-Token **und** das Sitzungstoken (`X-Quine-Session`). Nur das UI-Token (Skripte, Betreiber) heißt `system` mit Rolle `admin`; **wer es besitzt, umgeht die Anmeldung** (der Rückweg, falls sich alle Admins ausgesperrt haben). Eine ungültige, abgelaufene oder gesperrte Sitzung ist 401 und fällt nie auf `system` zurück; auch ein leerer Header nicht. Ist kein UI-Token gesetzt (nur lokal möglich), gibt es keinen `system`-Akteur: ohne Sitzung 401. `QUINE_WEB_PASSWORD` gehört der Web-UI und ist dort abgeschaltet, sobald der Server ein auth-Plugin meldet (die Web-UI warnt einmal); der Server meldet beim Start nur, dass ein auth-Plugin aktiv ist. Die Web-UI zeigt Benutzer und Rolle in der Kopfzeile, blendet Knöpfe aus, die die Rolle nicht erlaubt (der Server prüft trotzdem), und hat für Admins eine Benutzerverwaltung (Rolle ändern, sperren). Namen zu Benutzer-IDs liefert `GET /api/users/names` (jede Rolle).
- **Wer darf rein:** Jedes auth-Plugin hat in seiner Konfiguration `allowedUsers` (Login-Namen) und `allowedGroups` (z. B. GitHub-Organisationen), ohne Beachtung der Groß-/Kleinschreibung. Sind beide leer, kommt niemand herein. **Erster Admin:** Gibt es noch keinen Benutzer, wird nur der Login aus `QUINE_BOOTSTRAP_ADMIN` zugelassen und Admin; ohne die Variable startet die Anmeldung nicht und sagt, warum (403). Der Admin aus der Variable kommt auch später immer herein (auch bei leeren Regeln), damit der Betreiber nicht ausgesperrt wird. Neue Benutzer bekommen die Rolle aus `QUINE_DEFAULT_ROLE` (`viewer`, `member` oder `admin`; Standard `viewer`, anderes ist ein Startfehler).
- **Sitzungen:** Zufälliges 32-Byte-Token; die Datenbank hält nur den SHA-256. 7 Tage gültig, bei Benutzung gleitend erneuert, höchstens 30 Tage nach dem Anlegen. Abmelden löscht die Sitzung, Sperren löscht alle Sitzungen des Benutzers; abgelaufene Sitzungen und nie eingelöste States räumt der Server stündlich auf. Die Live-Verbindung (`/events`) hängt an der Sitzung, mit der das Ticket geholt wurde: Beim Abmelden und bei einer Sperre schließt der Server sie sofort, bei Ablauf spätestens nach einer Minute (Close-Code 4401, „Sitzung beendet“); die Web-UI holt dann ein neues Ticket und hört bei 401 auf. Ein Ticket des UI-Tokens ohne Sitzung bleibt ungebunden. Der `state` des Rückrufs gilt 10 Minuten, ist einmal nutzbar und an den Anbieter gebunden; ohne gültigen `state` gibt es bei Anbietern mit Weiterleitung keine Anmeldung.
- **Rollen** (der Server prüft sie bei jedem Aufruf; die Zuordnung steht in `apps/server/src/roles.ts`, eine unbekannte Route verlangt `admin`):

| Aktion | viewer | member | admin |
| --- | --- | --- | --- |
| Board, Aufgaben, Läufe, Logs, Plugins, Einstellungen ansehen | ja | ja | ja |
| Aufgaben anlegen, kommentieren (Änderungen anfordern), abbrechen, starten | – | ja | ja |
| Pläne freigeben oder ablehnen, Wiederholen | – | ja | ja |
| Projekte, Einstellungen und Plugin-Konfiguration ändern, Patch löschen, Benutzer verwalten | – | – | ja |

- **API:** `GET /api/auth/providers` (`{ id, displayName, kind }`, `kind` = `redirect` oder `form`, ein Feld des Anbieters; der Server ruft dafür `start` nicht auf), `POST /api/auth/:provider/start` `{ callbackUrl }`, `POST /api/auth/:provider/complete` `{ input, callbackUrl }` → `{ sessionToken, expiresAt, user }` (alle drei ohne Sitzung, nur mit UI-Token), `GET /api/me`, `POST /api/auth/logout`, `GET /api/users` und `PATCH /api/users/:id` (`role`, `disabled`, `displayName`; nur admin; der letzte aktive Admin lässt sich weder herabstufen noch sperren, 409). Fehler eines Plugins bei `start`/`complete` sind 401 „Anmeldung fehlgeschlagen: <erste Zeile, höchstens 300 Zeichen, Secrets und eingegebene Werte geschwärzt>“; Stacktraces, Tokens und Codes erscheinen nie. Fehlversuche bei `complete` warten zunehmend länger (400 ms je Fehlversuch, höchstens 5 s): Es zählt das Maximum der Zähler je Quelle, je Benutzername (Formular) und je Identität (angemeldet, aber nicht freigegeben), alle je Anbieter und im Arbeitsspeicher (höchstens 1000 Einträge, nach einer Stunde vergessen). Das ist nur eine Verzögerung, nie eine Sperre; ein richtiger Login geht immer durch. Die Quelle ist die Adresse des Aufrufers; `X-Forwarded-For` gilt nur mit `QUINE_TRUST_PROXY=1` (hinter einem vertrauenswürdigen Reverse-Proxy).
- **Wer war das:** Aufgaben haben `createdBy` (Benutzer-ID, `system` oder bei Tickets `system`), Pläne `approval.by` (Benutzer-ID, `system` oder `github:<login>` bei Freigabe per Label). Bei aktivem auth-Plugin zählt für Freigabe und Ablehnung die Sitzung; das Feld `by` im Body wird ignoriert. Ohne Plugin gilt `by` aus dem Body (Standard `operator`). Die Aufgabenansicht trägt `createdByName`, wenn `createdBy` ein Benutzer ist.

## Workflow einer Aufgabe

`new → triage → (waiting-for-info) → planning → awaiting-approval → (approved) → queued → running → in-review → done`

Verbindlich ist die Tabelle „Zustandsübergänge“ in [docs/decisions/0001-runde-1.md](docs/decisions/0001-runde-1.md#zustandsübergänge-verbindlich). Kurzform:

- `suggest`: Freigabe führt nach `approved`, erst ein manueller Start nach `queued`. `semi-auto`: Freigabe führt direkt nach `queued`. `autopilot` überspringt `awaiting-approval`.
- Abgelehnter Plan: `rejected → planning`. Review mit Änderungswünschen: `in-review → planning` (Autopilot: `queued`).
- Abo-Limit: Die Aufgabe geht zurück nach `queued`, der Lauf nach `limit-paused`.
- `failed` (Triage, Planung oder Lauf) ist über `retry` verlassbar. Endzustände sind `done` und `cancelled`; `cancel` ist aus jedem anderen Zustand erlaubt.

## Ticket-Annahme

Webhook (Push) oder Zeitplan (Pull) → nur Tickets mit `intakeLabel` → Triage → Plan → Freigabe → Job → Status und PR-Link zurück ins Ticket.

In Phase 1 gilt der Zeitplan (Pull, ohne Webhooks):

- Ein Projekt hat optional ein Tracker-Plugin (`trackerPlugin`, z. B. `@quine/plugin-tracker-github-issues`) und ein Label (`intakeLabel`, Standard `quine`); beides ist in der Web-UI beim Anlegen und Bearbeiten einstellbar. Das Tracker-Projekt (`owner/name`) wird aus der Repo-Adresse abgeleitet (nur Adressen der Form `https://<host>/<owner>/<name>`).
- Der Server fragt alle `QUINE_INTAKE_POLL_MS` (Standard 2 Minuten) für jedes Projekt mit Tracker die Issues mit dem Label ab, seit der letzten erfolgreichen Abfrage. Für jedes neue Issue entsteht **genau eine** Aufgabe (Quelle `tracker`, mit `externalId` und URL; erste Zeile des Titels als Titel, Text des Issues als Beschreibung, begrenzt auf 20 000 Zeichen). Ein schon übernommenes Issue wird nie noch einmal angelegt, auch nicht nach einem Neustart.
- **Issue-Texte sind fremde Eingaben.** Aufgaben aus einem Ticketsystem brauchen deshalb immer die Freigabe des Plans: Im Autopilot verhalten sie sich wie `semi-auto` (`awaiting-approval`). Der Mensch bleibt das Tor.
- Rückmeldung: Jede Statusänderung geht als Status ans Issue, der Pull Request als Link (Adresse und Titel), und braucht ein Plan die Freigabe, schreibt der Server **den Plan als Kommentar** ins Issue: Überschrift „Plan zur Freigabe“, Zusammenfassung, nummerierte Schritte, betroffene Dateien, Tests, Risiken und den Link zur Aufgabe in der Web-UI (`QUINE_WEB_PUBLIC_URL`). Je Plan gibt es genau einen Kommentar; nach einer Ablehnung und einem neuen Plan kommt ein neuer. Jeder Kommentar von Quine endet mit einer unsichtbaren Markierung `<!-- quine:<art> task=<taskId> plan=<planId> -->` (`plan` entfällt, wo es keinen Plan gibt). Der Plan stammt von einem Agent, der fremden Issue-Text gelesen hat, und wird entschärft: `@` bekommt dahinter ein Zero-Width Space (niemand wird benachrichtigt), `<!--` und `-->` werden maskiert (keine gefälschte Markierung). Ein Kommentar hat höchstens 60 000 Zeichen; darüber wird der Plan gekürzt, mit Hinweis und Link zur Web-UI. In der Stufe „Vorschlag“ steht nach der Freigabe „Start nötig: <Link>“. Hat der Tracker `listComments` und `listLabelEvents`, steht im Kommentar die Anleitung: „Freigeben: Label `quine:freigeben` setzen. Ablehnen: erst einen Kommentar mit dem Grund schreiben, dann Label `quine:ablehnen` setzen.“ Dazu der Hinweis, dass man auf GitHub dafür mindestens Triage-Rechte braucht und ob nur `approvers` zählen.
- **Freigabe und Ablehnung per Label (Entscheidung 0018, Teil B):** Bei jedem Durchlauf prüft der Server Issues mit `quine:freigeben` oder `quine:ablehnen`. Es zählt nur ein Label, das **nach** dem Senden des Plan-Kommentars gesetzt wurde (den Zeitpunkt merkt der Server selbst); bei beiden Labels zählt das jüngere. Wer darf, regelt die Plugin-Konfiguration `approvers` (Logins; leer = jeder, der Labels setzen kann, auf GitHub ab Triage-Rechten). Ein anderer bekommt einmal den Kommentar „@login darf nicht freigeben“, das Label wird entfernt. **Freigeben:** `approvePlan` mit `by: "github:<login>"`; in der Stufe „Vorschlag“ startet der Lauf gleich mit. **Ablehnen:** Grund ist der jüngste Kommentar desselben Logins nach dem Plan, ohne Quine-Markierung (höchstens 10 000 Zeichen); ohne Grund kommt ein Hinweis, das Label wird entfernt und nichts entschieden. Ist die Aufgabe nicht in `awaiting-approval`, wird nur das Label entfernt. Pläne ohne gemerkten Zeitpunkt (älter als diese Funktion) werden nicht per Label entschieden, dort gilt die Web-UI. Tracker ohne die beiden Methoden haben keine Freigabe per Label (einmal im Log gemeldet). Quine setzt `quine:freigeben` und `quine:ablehnen` nie selbst.
- **Reihenfolge und Abhängigkeiten aus dem Ticket (Entscheidung 0020):**
  - **Priorität:** Die Labels `quine-prio:0` bis `quine-prio:3` setzen die Priorität (0 = höchste). Ohne Label gilt 1, bei mehreren die kleinste Zahl; andere Werte werden ignoriert. Die Priorität folgt dem Label, solange die Aufgabe im Status `new` bis `queued` ist. Die Labels heißen bewusst nicht `quine:…`, weil der Server die Status-Labels `quine:<status>` verwaltet und dabei andere `quine:`-Labels entfernt.
  - **„blocked by“:** Bei jedem Durchlauf gleicht der Server für jede Aufgabe aus dem Tracker im Status `new` bis `queued` die Blocker des Tickets ab (nur, wenn das Tracker-Plugin `listBlockers` hat; höchstens 50 Abfragen je Projekt und Durchlauf, was am längsten nicht abgeglichen wurde, kommt zuerst). Gibt es zu einem Blocker eine Aufgabe aus dem Tracker (in irgendeinem Projekt), kommt sie in `dependsOn`: Der Build wartet bis zu ihrem `done`, also bis ihr Pull Request gemergt ist; geplant wird sofort. Ein Blocker ohne Quine-Aufgabe zählt als erfüllt, wenn er geschlossen ist, sonst als **externer Blocker**: Der Build startet nicht, bis er geschlossen ist (Planen ist erlaubt). Wird ein Blocker im Ticket entfernt, fällt die Abhängigkeit weg; per API gesetzte Einträge in `dependsOn` bleiben. Ab `running` ändert sich nichts mehr.
  - **Fail closed:** Eine Aufgabe, deren Tracker `listBlockers` hat, wird erst gebaut, nachdem seit dem Start des Servers einmal erfolgreich abgeglichen wurde. Danach gilt der letzte erfolgreiche Stand; ein Fehler beim Abgleich behält ihn.
  - **Warte-Kommentar:** Wartet eine Aufgabe (Status `queued` oder `approved`) nur noch auf Abhängigkeiten, schreibt der Server einmal je Stand „Wartet auf #31 (noch nicht gemergt), owner/x#5 (offen).“ ins Ticket. Eine abgebrochene oder fehlgeschlagene Abhängigkeit blockiert weiter und wird so genannt („#31 (abgebrochen)“). Das Board zeigt, worauf die Aufgabe wartet.
  - **Zyklus:** Ergäbe die Liste einen Kreis (A wartet auf B, B auf A, auch über andere Projekte oder per API gesetzte Einträge), wird sie nicht übernommen. Es gibt ein `server.error` und einmal einen Kommentar im Ticket.
  - **Fehler** beim Lesen der Blocker: `server.error`, die bisherigen Abhängigkeiten bleiben, der nächste Durchlauf versucht es erneut.
- Fehler des Ticketsystems (z. B. 403, Netz) brechen nichts ab: Sie erscheinen als `server.error`, und der nächste Durchlauf versucht es erneut, ohne dass etwas doppelt entsteht.

## Nicht im Scope von Phase 1

Weitere Agents, GitLab, Jira/Linear, Craft-Anything-Analyzer, Evals, Rechte pro Projekt, Postgres. (Benutzer und Rollen: siehe „Benutzer, Anmeldung und Rollen“; die Oberfläche dazu folgt.)

## Abnahmetest Selbstreplikation (Phase 6)

Factory N baut aus `SPEC.md`, `ARCHITECTURE.md`, `packages/plugin-sdk` und dem Evidence-Store in einer leeren Sandbox eine Factory N′. N′ besteht alle Tests und die Eval-Suite, setzt ein neues Issue am eigenen Repo um und gelingt mit mindestens zwei verschiedenen Agents, ohne Craft Anything als Build-Steuerung.
