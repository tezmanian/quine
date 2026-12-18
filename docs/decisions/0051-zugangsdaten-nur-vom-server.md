# Entscheidung 0051: Worker ohne eigene Zugangsdaten (alles je Job vom Server)

Stand: 2026-12-18 · **Entwurf, wartet auf Freigabe durch den Betreiber.** Anlass: Ein Worker soll auf einem zweiten Rechner laufen können, ohne dass dort Token liegen. Ein kompromittierter Worker-Rechner soll keine dauerhaft gespeicherten Zugangsdaten verlieren. **Nur Entwurf, keine Umsetzung.** Gebaut wird nach der Freigabe in eigenen Tickets (Bausteine A–H). Dieser Entwurf ändert 0048, 0037 und 0017 nicht.

Mit „**Vorschlag**“ gekennzeichnete Alternativen sind meine Empfehlung; der Betreiber muss nur ankreuzen.

Bezüge: 0048 (Agent-Zugangsdaten in der UI), 0037 (Tresor), 0017 (Deployment), `docs/architecture/apps-server-zugangsdaten-der-agenten-im-worker.md`.

## Ausgangslage

- **Ziel-`.env` eines Workers:** `QUINE_SERVER_URL`, `QUINE_WORKER_TOKEN`, `QUINE_WORKER_ID`, `DOCKER_GID`, `QUINE_WORK_DIR`, `QUINE_NETWORK_EXTRA` (optional `QUINE_MODEL`/`QUINE_EFFORT`). Keine Token.
- **Agent-Zugangsdaten** (`CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON`) liefert der Server nach 0048 schon beim Claim (`agentSecrets`), nur für Namen aus `permissions.secrets` des Agent-Plugins des Jobs. Der Rückfall ist die `.env` des Workers.
- **Transport nach 0048 (2c):** nur über https oder bei Loopback/Compose-Netz (`agentSecrets.allowPlainHttpHosts`). Ein Worker auf einem anderen Rechner per http bekommt nichts und braucht die `.env`.
- **SCM-Token:** `GITHUB_TOKEN` (`scm-github`; entsprechend `GITEA_TOKEN`, `GITLAB_TOKEN`, je in `permissions.secrets` des Plugins) kommt im Worker **nur** aus der `.env`: `startup.ts` baut den `PluginHost` mit `envSecretSource(env)`. Der Worker braucht es für Klonen und Push. Der Server hat das Token selbst schon in seiner `.env`.
- `deploy/docker-compose.yml` reicht `GITHUB_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` und `CODEX_AUTH_JSON` an den Worker durch; `QUINE_WORKER_TOKEN` ist ein gemeinsames Token für alle Worker (Server: `config.workerToken`).
- Das Audit kennt schon `agent_secret.set`, `.delete`, `.test` und `.refresh` (Rückgabe erneuerter Agent-Werte, `agent-secrets-api.ts`) (`audit-log.ts`); eine Ausgabe je Job (Claim) ist dort nicht erfasst (Annahme nach Stichprobe, im Baustein E zu prüfen).
- `packages/plugin-sdk/src/index.ts` bleibt unverändert.
- **Nicht belegt:** Aussagen zu GitHub-App-Installationstoken (Laufzeit, Repo-Begrenzung, Rechte) und zu TLS stammen aus dem Wissensstand, nicht aus einer Doku, die ich einsehen konnte. Sie stehen unten als **Annahme** und sind vor Baustein A gegen die Anbieter-Doku zu belegen. Ebenso nicht belegt ist, wie `scm-gitea` und `scm-gitlab` ihr Token im Worker verwenden (Git-Remote, Header, API); das ist vor Baustein A zu lesen.

## Entscheidung

Leitlinie: **Fail closed.** Zugangsdaten gehen nie in die Sandbox, den Prompt, Logs, Export oder auf die Platte des Workers. Kann eine Grenze nicht durchgesetzt werden, wird nichts ausgegeben und der Job meldet es im Ticket.

### 1. SCM-Token je Job

Der Server gibt das SCM-Token mit dem Claim aus, **nur für das Repo des Jobs** und nur für den Namen, den das SCM-Plugin des Projekts in `permissions.secrets` deklariert. Wie bei 0048: nur im Speicher, gilt nur für Klonen und Push des Workers, geht in die bekannten Secrets (Push-Prüfung, Log-Maskierung), kommt nie in die Sandbox des Agenten und wird nach dem Job verworfen.

Alternativen:

- [x] (a) **Vorschlag:** Kurzlebiges Token je Repo, wo der Hoster es kann (GitHub-App-Installationstoken, begrenzt auf das Repo des Jobs, Laufzeit etwa 1 h; **Annahme, unbelegt**). Wo der Hoster das nicht kann oder keine App eingerichtet ist, **Rückfall auf das vorhandene PAT des Servers** (b), und die UI zeigt das als „PAT, nicht je Repo begrenzt“.
  - Rechte: am kleinsten; nur das Repo des Jobs, Ablauf nach kurzer Zeit.
  - Aufwand: hoch (App anlegen, Privatschlüssel im Tresor, Token-Erzeugung im Server, Erneuerung bei langen Jobs).
  - `scm-gitea`/`scm-gitlab`: kennen (nach meinem Wissensstand, unbelegt) keine gleichwertigen App-Tokens je Repo; sie bleiben bei (b). Ein Zugriffstoken je Projekt (GitLab Project Access Token, Gitea) wäre später ein eigener Baustein.
- [ ] (b) Das vorhandene PAT des Servers, je Job ausgegeben.
  - Rechte: so breit wie das PAT (alle Repos des Kontos); ein abgefangenes Token gilt bis zum Widerruf.
  - Aufwand: klein; gleiche Form wie 0048, funktioniert für alle drei SCM-Plugins.
  - Folge für gitea/gitlab: keine Plugin-Änderung nötig, nur der Weg des Wertes ändert sich.
- [ ] (c) Push durch den Server statt durch den Worker.
  - Rechte: der Worker braucht gar kein SCM-Token.
  - Aufwand: sehr hoch. Der Worker müsste Commits oder Bundles zum Server schicken; der Server müsste sie prüfen und pushen. Das ändert die Push-Prüfung (Secret-Scan im Worker), Klonen bräuchte weiter einen Weg, und die SCM-Plugins laufen heute im Worker. Folgen für `scm-gitea`/`scm-gitlab`: Push und Prüfung müssten dort ebenfalls umziehen.
  - Nicht jetzt; als spätere Härtung vermerkt.

SDK: Reicht `permissions.secrets` samt `deps.secrets` im Worker nicht aus, um einen Wert je Job an ein SCM-Plugin zu geben (der `PluginHost` hat eine feste `SecretSource`), wird nur ein Vorschlag in `inbox/` abgelegt (`inbox/2026-12-18-scm-zugangsdaten-je-job.md`). Das SDK bleibt unverändert; ein Weg über die Worker-Seite (`SecretSource` des Hosts je Job) ist zuerst zu prüfen.

### 2. Agent-Zugangsdaten und `.env`-Rückfall

Agent-Zugangsdaten kommen weiter aus dem Tresor (0048). Alternativen für den Rückfall auf die Worker-`.env`:

- [x] (a) **Vorschlag:** Der Rückfall ist **abschaltbar**, Standard **an** (wie heute). Einstellung im Worker (z. B. `QUINE_ENV_FALLBACK=off`; Name ist ein Vorschlag) und/oder im Server (`agentSecrets.envFallback`). Ist er aus, ignoriert der Worker `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON` und das SCM-Token aus der eigenen Umgebung; fehlt der Wert vom Server, scheitert der Job mit klarer Meldung im Ticket (kein stiller Rückfall).
- [ ] (b) Rückfall später ganz entfernen. Erst nach einer Übergangszeit und einer eigenen Entscheidung.
- [ ] (c) Nichts ändern.

Gilt nur, wenn der Server den Wert ausgeben darf (Transport, Punkt 3) und `QUINE_SECRETS_KEY` gesetzt ist (0048, 7).

### 3. Transport für entfernte Worker

- Gibt der Server Zugangsdaten an einen Worker **außerhalb von Loopback/Compose-Netz**, ist **https Pflicht** (wie 0048 2c). Das gilt jetzt auch für das SCM-Token.
- **Per http bekommt ein solcher Worker nichts.** Der Job meldet im Ticket und auf der Seite „Worker“ einen klaren Fehler („Zugangsdaten nicht ausgegeben: Verbindung nicht über https“), sofern der Rückfall aus ist; ist er an, gilt die `.env` wie bisher mit Hinweis.
- Wie der Betreiber https einrichtet:
  - [x] (a) **Vorschlag:** Reverse-Proxy vor dem Worker-Endpunkt (Caddy, nginx, Traefik) mit Zertifikat des Betreibers. Der Server vertraut `X-Forwarded-Proto` nur von konfigurierten Proxy-Adressen (Einstellung, Standard leer = kein Vertrauen). Aufwand beim Server klein.
  - [ ] (b) TLS direkt im Server mit eigenem Zertifikat bzw. eigener CA (Zertifikatspfade, Worker vertraut der CA über Datei oder `NODE_EXTRA_CA_CERTS`). Aufwand größer (Erneuerung, CA-Verteilung); nur wenn kein Proxy gewünscht ist.
  - [ ] (c) Beides unterstützen.
- Annahme (unbelegt): Ob der Server `https` sicher erkennt, hängt von der Proxy-Konfiguration ab; Baustein C legt die Prüfung und einen Test mit gefälschtem Header fest (Header ohne konfigurierten Proxy zählt nicht).

### 3a. Verschlüsselung der Werte mit dem Schlüssel des Workers

Ergänzung außerhalb der sieben Ticketpunkte, auf Wunsch des Betreibers (18.12., 16:29, im Chat; Kommentar im Ticket #570): Die Zugangsdaten werden bei der Übertragung zusätzlich verschlüsselt, mit einem Schlüssel des Workers. So liest sie auch jemand nicht mit, der den Verkehr zwischen Server und Worker sieht (http im LAN, ein Proxy, der TLS beendet, Logs eines Proxys).

- **Schlüsselpaar des Workers:** Der Worker erzeugt beim ersten Start ein Schlüsselpaar (Vorschlag: X25519, Node-`crypto` aus der Standardbibliothek, keine neue Abhängigkeit). Der private Schlüssel liegt nur im Datenordner des Workers (`/worker-data`, Rechte 0600). **Grenze:** Das ist ein dauerhaft gespeicherter privater Schlüssel auf der Platte des Workers; wer den Rechner kompromittiert, kann damit Werte entschlüsseln, die an diesen Worker ausgegeben werden, bis der Schlüssel widerrufen ist (das Ziel „keine dauerhaft gespeicherten Zugangsdaten“ gilt für die Werte, nicht für diesen Schlüssel). Er geht nie in die Sandbox, nie in Logs, Export oder Prompt und verlässt den Worker nie. Der öffentliche Schlüssel geht mit dem Claim bzw. der Anmeldung an den Server.
- **Bestätigung des Schlüssels:** Ein neuer oder geänderter öffentlicher Schlüssel gilt erst, wenn ein Admin ihn auf der Seite „Worker“ bestätigt. Die UI zeigt den Fingerabdruck, und der Worker schreibt denselben Fingerabdruck beim Start ins Log. Sonst könnte jeder mit dem Worker-Token einen eigenen Schlüssel anmelden und die Werte lesen. Bestätigen und Widerrufen nur als Admin, auf jedem Weg, mit Audit (`worker_key.confirm`, `worker_key.revoke`, ohne Schlüsselmaterial außer dem Fingerabdruck). Der Schlüssel ist an die Worker-ID gebunden (und an das Token je Worker, 4).
- **Verschlüsselung je Wert:** Der Server verschlüsselt jeden ausgegebenen Wert einzeln für den bestätigten Schlüssel des Workers. Vorschlag: kurzlebiges X25519-Schlüsselpaar des Servers je Ausgabe, HKDF-SHA-256, AES-256-GCM. Zusätzliche Daten (AAD): Job-ID, Worker-ID, Name des Werts und Version. Ein mitgeschnittener Wert gilt damit weder für einen anderen Job noch für einen anderen Worker oder einen anderen Namen. Der Klartext entsteht erst im Speicher des Workers, danach gilt alles aus 0048 Punkt 2 und 5 (bekannte Secrets, nie auf die Platte, Verwerfen nach dem Lauf).
- **Rückweg:** Auch Rückgaben (Codex-`auth.json`, 0048 Punkt 3) verschlüsselt der Worker, und zwar für einen öffentlichen Schlüssel des Servers. Der Worker kennt diesen Schlüssel aus der Bestätigung (Fingerabdruck in der UI und im Server-Log).
- **Verhältnis zu https (3):**
  - [ ] (a) Ausgabe per http mit bestätigtem Schlüssel (Einstellung, Standard aus). **Zurückgestellt, bis die Integritätsfrage (Signatur der Claim-Antwort, offener Punkt 8) geklärt ist.** Risiko: Ein Angreifer im Netz kann Prompt und Plan verändern, und der Worker pusht das Ergebnis mit gültigem Token. Das würde die https-Pflicht aus 0048 2c lockern.
  - [x] (b) **Vorschlag:** Nur zusätzlich zu https. Per http gibt es weiterhin nichts, auch nicht mit bestätigtem Schlüssel. Die Verschlüsselung schützt dann zusätzlich gegen Proxys, die TLS beenden, und gegen Proxy-Logs.
  - [ ] (c) Keine Verschlüsselung, nur https.
- **Grenze (Annahme, unbelegt):** Die Verschlüsselung schützt die **Vertraulichkeit der Werte**, nicht den übrigen Job. Wäre (a) gewählt, könnte ein Angreifer im Netz Job-Inhalte, also Ticket, Plan und Prompt-Bausteine, lesen und verändern, und das Worker-Token mitschneiden. Das ist ein offener Punkt (8); mit dem Vorschlag (b) entsteht es nicht. Für Worker außerhalb eines vertrauenswürdigen Netzes bleibt https die Empfehlung.
- **Fehlerfälle (fail closed):** Kein bestätigter Schlüssel, Entschlüsselung scheitert, AAD passt nicht, Schlüssel widerrufen ⇒ kein Wert. Der Job meldet einen klaren Fehler, ohne Schlüssel- oder Wertdetails. Ist der `.env`-Rückfall an (2), gilt er wie bisher.
- **Neuer Schlüssel:** Geht der Datenordner verloren oder wird der Rechner neu aufgesetzt, braucht es eine neue Bestätigung. Der alte Schlüssel wird beim Bestätigen des neuen widerrufen.

### 4. Worker-Token

- [ ] (a) Ein gemeinsames `QUINE_WORKER_TOKEN` für alle Worker (heute).
- [x] (b) **Vorschlag:** **Ein Token je Worker**, in der Web-UI anlegen und widerrufen (Seite „Worker“). Der Server speichert nur einen Hash (nie den Klartext, Anzeige nur einmal bei der Anlage). Ein verlorener Rechner wird einzeln gesperrt; sein Token kann nach dem Widerruf nichts mehr abholen. Das gemeinsame Token bleibt gültig, solange der Betreiber es setzt (Rückwärtsverträglichkeit, 7); es gilt als „Alt“ und wird in der UI so markiert.
  - Rechte: Anlegen/Widerrufen nur als Admin, auf jedem Weg (REST, MCP-Schreibwerkzeuge, Chat), nicht mit eingeschränkten Token.
  - Gespeicherter Zustand ⇒ Eintrag in `export.test.ts` (Hashes nicht exportieren oder bewusst ausnehmen) und Route ⇒ `ui-actions`.
- [ ] (c) Beides parallel ohne Markierung.

Die Worker-ID (`QUINE_WORKER_ID`) bindet das Token: Ein Token je Worker gilt nur für diese ID (Vorschlag).

### 5. Rechte und Audit

- **Audit je Ausgabe:** Neue Aktionen, z. B. `worker_secret.issue` und `worker_secret.refresh` (Erneuerung der SCM-Token; getrennt vom vorhandenen `agent_secret.refresh`, damit Ausgabe und Rückgabe nicht vermischt werden; Erneuerung über den Job-Token-Endpunkt; Namen sind Vorschläge), mit **Name des Secrets, Job, Worker, Zeit, Quelle** (Projekt/global/Server-`.env`) und **ohne Wert**, auch nicht als Länge oder Prüfsumme. Verweigerte Ausgaben (http, Rückfall aus, Name nicht deklariert) werden mit Grund vermerkt.
- **Begrenzung:** Ausgegeben werden nur Namen, die das Plugin des Jobs (Agent und SCM) in `permissions.secrets` deklariert **und** die der Job braucht (SCM-Token nur für das Repo des Jobs; Agent-Namen nur für den gewählten Agenten). Andere Tresor-Werte gehen nie mit.
- Ein widerrufenes oder unbekanntes Worker-Token bekommt weder Jobs noch Werte.

### 6. Betrieb

- Neue Compose-Vorlage `deploy/docker-compose.worker.yml` nur für den Worker, **ohne Pflichtwerte von Server und Web**, mit `QUINE_SERVER_URL` aus der `.env`. Auswahl über `COMPOSE_FILE` in `deploy/.env`. Sie reicht keine Token durch.
- `docs/betrieb.md` bekommt den Abschnitt „Worker auf einem zweiten Rechner“ (Voraussetzungen, https, Token je Worker anlegen, Docker-Socket und `DOCKER_GID`, `QUINE_WORK_DIR`, Prüfung auf der Seite „Worker“).
- **Umstiegsanleitung:** Token aus der Worker-`.env` entfernen (`GITHUB_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON`), Werte im Tresor setzen (0048), Rückfall abschalten (2), Testjob starten, alte Token beim Anbieter ersetzen, wenn sie auf einem Rechner lagen, der nicht mehr vertrauenswürdig ist.
- In diesem Entwurf wird `deploy/` nicht geändert.

### 7. Rückwärtsverträglichkeit

- Ältere Worker und Server laufen unverändert weiter: Der Worker meldet eine neue Fähigkeit (z. B. `job-secrets`); ohne sie gibt der Server nichts Neues aus. Ältere Server ignorieren neue Felder im Worker (wie bei 0048).
- Bestehende Installationen mit `.env` laufen ohne Änderung. Die neue Strenge (Rückfall aus, nur Token je Worker) ist **Standard aus**. Die https-Pflicht für die Ausgabe von Zugangsdaten außerhalb von Loopback/Compose-Netz (0048 2c, Abschnitt 3) gehört nicht dazu: Sie gilt immer und ist nicht abschaltbar; per http gibt es weiterhin nichts.
- Das gemeinsame `QUINE_WORKER_TOKEN` bleibt gültig.

## Bausteine

Jeder Baustein ist für sich mergebar. Jeder bringt Tests (vitest) und die Vollständigkeitstests des Repos: neue Einstellung ⇒ Texte de/en und Fixture unter `apps/server/test/fixtures/settings/`; neue Route ⇒ `ui-actions` bzw. `ROUTE_ACCESS`; neue Audit-Aktion ⇒ Audit-Tests; gespeicherter Zustand ⇒ `export.test.ts`.

| Baustein | Inhalt | Voraussetzung | Nachweis |
|---|---|---|---|
| A | Claim-Erweiterung: SCM-Token je Job (nur Repo des Jobs, nur deklarierter Name) und Weg zum SCM-Plugin im Worker (Quelle je Job), nur im Speicher, in bekannten Secrets, nicht in der Sandbox | Freigabe, Punkt 1; Belege zu App-Tokens und gitea/gitlab; ggf. Inbox-Vorschlag beantwortet | Tests: Claim mit/ohne Wert, nie in `run-agent.json`, Prompt, Export, Logs; Push-Prüfung kennt das Token |
| B | Einstellung für den `.env`-Rückfall (Worker und/oder Server), Standard an | A | Test je Wert; Einstellung ⇒ Fixture und Texte de/en; Fehlermeldung im Ticket |
| C | https-Prüfung vor jeder Ausgabe, Fehleranzeige im Ticket und auf der Seite „Worker“, Vertrauen in Proxy-Header nur aus Einstellung | A | Tests: http fremd ⇒ nichts; Loopback/Compose ⇒ Ausgabe; gefälschter Header ohne Proxy ⇒ nichts |
| D | Token je Worker (anlegen, widerrufen, Hash, Bindung an Worker-ID), Alt-Token markiert | Freigabe, Punkt 4 | Tests: Widerruf sperrt sofort; Rechte auf allen Wegen; `export.test.ts`; `ui-actions` |
| E | Audit je Ausgabe (Name, Job, Worker, ohne Wert) und Begrenzung auf deklarierte Namen | A | Audit-Test ohne Wert; Test mit nicht deklariertem Namen |
| F | `deploy/docker-compose.worker.yml`, `docs/betrieb.md` (Abschnitt „Worker auf einem zweiten Rechner“, Umstiegsanleitung, Schlüssel bestätigen) | B, C, D (H optional) | `docker compose config` mit nur den Pflichtwerten des Workers; Doku-Prüfung |
| G | Doku: Themendateien unter `docs/spec/` und `docs/architecture/` (bestehenden Text umschreiben), Einträge in `SPEC.md` und `ARCHITECTURE.md`, falls neue Dateien | je nach Baustein im selben PR | `docs-index.test.ts` |
| H | Schlüsselpaar des Workers, Bestätigung in der UI (Fingerabdruck), Verschlüsselung je Wert mit AAD (Job, Worker, Name, Version), verschlüsselte Rückgabe, **optional und nachrangig, nur nach Bestätigung von 3a**; keine Einstellung für Ausgabe per http | A, D | Tests: falscher Job/Worker/Name in AAD ⇒ Fehler; unbestätigter oder widerrufener Schlüssel ⇒ nichts; privater Schlüssel nie in Sandbox, Log, Export; Datei 0600 |

G wird jeweils im PR des zugehörigen Bausteins mitgeliefert; die Zeile steht hier nur, damit es nicht vergessen wird.

## Offene Punkte für den Betreiber (mit Annahme)

1. SCM-Token: Vorschlag (a), kurzlebig wo möglich, sonst PAT des Servers. Annahme: GitHub-App wird eingerichtet; sonst gilt (b).
2. Rückfall: Vorschlag (a), abschaltbar, Standard an.
3. https: Vorschlag Reverse-Proxy; TLS im Server nur auf Wunsch.
4. Token je Worker: Vorschlag ja, gemeinsames Token bleibt gültig.
5. `scm-gitea`/`scm-gitlab`: Vorschlag, vorerst nur PAT je Job; Projekt-Token später.
6. Soll das SCM-Token bei sehr langen Jobs erneuert werden (Ablauf bei 1 h, Annahme)? Vorschlag: ja, der Worker holt bei Bedarf ein neues Token über einen **neuen** Job-Token-Endpunkt (existiert heute nicht; Teil von Baustein A, mit Audit `worker_secret.refresh`).
7. Soll der Worker bei abgeschaltetem Rückfall ohne Server-Verbindung gar keine Jobs annehmen? Vorschlag: ja (er hat ohnehin keine).
8. Verschlüsselung mit dem Schlüssel des Workers (3a, vom Betreiber verlangt, Ticket #570): Zu klären ist nur (a) gegen (b). Vorschlag (b): nur zusätzlich zu https, per http gibt es weiterhin nichts. (a) (Ausgabe per http mit bestätigtem Schlüssel) bleibt wählbar, ist aber zurückgestellt, bis die Integritätsfrage gelöst ist: Müssen Job-Inhalte per http vor Veränderung geschützt werden, z. B. durch eine Signatur des Servers über die Claim-Antwort mit einem Schlüssel, dessen Fingerabdruck der Worker kennt? Vorschlag: ja, vor jeder http-Freigabe. Ohne Antwort bleibt für Worker außerhalb des eigenen Netzes nur https.

## Nicht Teil dieser Entscheidung

- Umsetzung; sie folgt nach der Freigabe in eigenen Tickets.
- Änderung von `packages/plugin-sdk/src/index.ts`.
- Änderung von 0048, 0037 und 0017. Widersprüche stehen als offene Punkte, nicht als Änderung.
- Push durch den Server (Alternative 1c), außer als spätere Härtung.
- Benutzer-Anmeldungen und das Erzeugen der Token beim Anbieter.

Verwandt: 0048, 0037, 0017, 0049.
