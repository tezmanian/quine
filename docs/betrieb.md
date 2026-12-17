# Betrieb auf einem Server (Docker Compose)

Quine läuft als drei Dienste (`server`, `web`, `worker`) aus **einem** Image (`deploy/Dockerfile`). Zielsystem: ein Proxmox-LXC mit Docker
auf einem kleinen Rechner (z. B. HP Thin Client), zunächst nur im internen Netz (HTTP). Hintergrund: Entscheidung 0017, Punkt 1.

> **Wichtig:** Der Worker bekommt den Docker-Socket (`/var/run/docker.sock`). **Der Docker-Socket ist praktisch root auf dem Host.**
> Wer den Worker-Container übernimmt, übernimmt den Rechner. Deshalb: eigener LXC nur für Quine, kein Fremdzugriff.
> Quine gehört **nie ohne HTTPS ins Internet** (siehe Abschnitt 6).

## 1. Proxmox-LXC vorbereiten

- Unprivilegierten Container anlegen (Debian 12 oder Ubuntu 24.04), mindestens 2 CPUs, 8 GB RAM, 40 GB Platte.
- Optionen für Docker im Container: **`nesting=1`** und **`keyctl=1`**. Auf dem Proxmox-Host:
  ```bash
  pct set <ID> --features nesting=1,keyctl=1
  pct reboot <ID>
  ```
- Im Container Docker Engine mit dem Compose-Plugin installieren (https://docs.docker.com/engine/install/), Git dazu.

## 2. Installation

```bash
git clone <Adresse dieses Repos> /opt/quine
cd /opt/quine/deploy
cp .env.example .env
cp worker-plugins.example.json worker-plugins.json
```

1. **`deploy/.env` ausfüllen** (die Datei ist von Git ausgeschlossen; `.env.example` enthält nur Namen):
   - Optional: `QUINE_LOG_LEVEL` (`debug`, `info`, `warn` oder `error`; ohne Angabe `info`). Mit `info` fehlen die `debug`-Zeilen im Server-Log, darunter die Octokit-Zeilen der GitHub-Plugins (`Octokit { message: 'request' }` samt Anfrage und Laufzeit); wer sie braucht, setzt `QUINE_LOG_LEVEL=debug`. Ein ungültiger Wert verhindert den Start.
   - Optional für die Anmeldung mit auth-Plugin (Entscheidung 0017, ab Teil 3): `QUINE_BOOTSTRAP_ADMIN` (Login-Name des ersten Admins) und `QUINE_DEFAULT_ROLE` (`viewer`, `member`, `maintainer` oder `admin`; ohne Angabe `viewer`). Ist ein auth-Plugin aktiv, ist `QUINE_UI_TOKEN` ein Admin-Schlüssel (er umgeht die Anmeldung, bleibt aber der Rückweg, falls sich alle Admins ausgesperrt haben): geheim halten.
   - Tokens zufällig erzeugen: `openssl rand -hex 32` für `QUINE_WORKER_TOKEN` und `QUINE_UI_TOKEN`; dazu `QUINE_WEB_PASSWORD`.
   - Adressen so, wie der **Browser** sie erreicht (Pflicht, `localhost` funktioniert auf einem Server nicht), z. B. bei `192.168.1.50`: `QUINE_WEB_PUBLIC_URL=http://192.168.1.50:3000`,
     `QUINE_WEB_ORIGIN=http://192.168.1.50:3000`, `QUINE_SERVER_PUBLIC_URL=http://192.168.1.50:3001`.
   - `GITHUB_TOKEN` (fein granuliert: Contents, Pull requests und Issues je „Read and write“; Workflows „Read and write“ nur, wenn Quine CI-Dateien ändern darf) und `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`). Für die Reparatur roter CI braucht das GitHub-Token zusätzlich Actions „Read and write“.
   - `QUINE_NETWORK_EXTRA=registry.npmjs.org`: Die Sandbox des Agents erreicht sonst nur `api.anthropic.com`; ohne die npm-Registry kann der Agent kein `pnpm install` ausführen und baut ohne Tests und Typecheck.
2. **Docker-GID** der Gruppe des Sockets auslesen und als `DOCKER_GID` eintragen (der Worker läuft nicht als root, `group_add` gibt ihm Zugriff):
   ```bash
   stat -c %g /var/run/docker.sock
   ```
3. **Arbeitsverzeichnis** auf dem Host anlegen und dem Benutzer des Containers (UID/GID 1000) geben:
   ```bash
   sudo mkdir -p /srv/quine/work
   sudo chown 1000:1000 /srv/quine/work
   ```
   Im **unprivilegierten LXC** sind die UIDs verschoben: UID 1000 im Container ist auf dem Proxmox-Host `101000` (Standard-Bereich ab 100000).
   Im Container selbst genügt `chown 1000:1000` wie oben; legt man das Verzeichnis dagegen auf einem Bind-Mount des Proxmox-Hosts an, gilt
   `chown 101000:101000 <Pfad>` auf dem Host.
   Das Verzeichnis muss im Worker-Container **unter demselben Pfad** liegen wie auf dem Host (`QUINE_WORK_DIR`, Standard `/srv/quine/work`):
   Die Sandbox hängt den Klon mit `docker run -v <Pfad>:…` ein, und Docker löst den Pfad auf dem **Host** auf.
4. Bauen und starten:
   ```bash
   docker compose build
   docker compose up -d
   docker compose ps
   ```
   Die Web-UI ist danach unter `http://<Server>:3000` erreichbar. Beim ersten Start baut der Worker das Sandbox-Image `quine-sandbox` selbst (mehrere Minuten).

### Abhängigkeiten vor dem Agent installieren (`sandbox.setupCommand`)

In den Projekteinstellungen (Abschnitt „Vorbereitung der Sandbox“) lässt sich ein Befehl setzen, den der Worker nach dem Klonen und vor dem Agent in der Sandbox ausführt. Empfehlung für pnpm-Repos: `pnpm install --frozen-lockfile`. So hat der Agent (im Review läuft der Befehl standardmäßig nicht; `sandbox.setupFor` = „Alle Phasen“ schaltet das ein, ebenso `review.runTests` = „Tests der geänderten Pakete“ bzw. „Eigener Befehl“, womit der Worker die Tests im Review selbst ausführt) `node_modules` und kann Tests und Typecheck ausführen, statt darauf zu hoffen, dass er selbst installiert. Der Befehl läuft ohne Zugangsdaten und nur mit den Netz-Grenzen der Sandbox; die Registry muss über `QUINE_NETWORK_EXTRA` erreichbar sein (sonst steht im Live-Log ein Hinweis). Die Zeitgrenze `sandbox.setupTimeoutMinutes` (Standard 10 Minuten) gilt je Lauf. Scheitert der Befehl, läuft der Lauf weiter, der Agent erfährt es, und der Pull Request nennt es; bei „Worker erzwingt Prüfung“ endet der Lauf vor dem Push. Der Worker schließt `node_modules/` selbst von Zwischensicherung, Patch und Push aus (nur im Klon des Workers); der Eintrag in `.gitignore` bleibt als Zusatz für lokale Entwickler empfohlen. Wer `node_modules` bewusst einchecken will, kann das über den Worker nicht.

### Sandbox-Image mit Chromium (e2e-Tests des Agents)

Das Sandbox-Image `quine-sandbox` enthält seit Image-Stand 2 Playwright und Chromium (beim Bauen installiert, kein Netz zur Laufzeit), damit der Agent geänderte oder neue e2e-Specs einzeln ausführen kann (`pnpm --filter @quine/web exec playwright test <datei>`). Der Hinweis im Prompt erscheint nur, wenn das Projekt eine `playwright.config.*` hat, die Vorbereitung gelungen ist und `checks.mode` nicht `off` ist. Der Browser läuft mit denselben Grenzen wie der Agent (Egress-Proxy, keine Zugangsdaten); er braucht nur localhost.

- **Größe und Bauzeit:** nicht gemessen (die Entwicklungs-Sandbox hat kein Docker). Erwartet: Chromium und die apt-Abhängigkeiten machen das Image um grob 400 bis 700 MB größer, der Bau dauert einige Minuten länger. Nach dem Bau messen: `docker image inspect --format '{{.Size}}' quine-sandbox` und hier eintragen.
- **Neubau:** Ein vorhandenes Image ohne Label `quine.image.version` oder mit älterem Stand erkennt das Sandbox-Plugin als veraltet und baut es beim nächsten Start neu. Von Hand: `docker rmi quine-sandbox` (oder `pnpm --filter @quine/plugin-sandbox-docker image:build`), danach `docker compose up -d worker`. Neu bauen ist auch nötig, wenn `@playwright/test` im Repo aktualisiert wird (`ARG PLAYWRIGHT_VERSION` im Dockerfile mitziehen).
- **Prüfung:** `docker run --rm quine-sandbox playwright --version` und `docker run --rm quine-sandbox sh /opt/quine/selftest.sh`.

### Test-Suite in der Sandbox

`scripts/sandbox-suite.sh` lässt `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm -r build` und `pnpm -r --no-bail --if-present test` in einem Container laufen, der wie eine Agent-Sandbox gestartet wird (cap-drop ALL, no-new-privileges, read-only, tmpfs `/tmp` und HOME, Limits, Egress-Proxy mit Allowlist `registry.npmjs.org`, Benutzer wie der Provider). Die Docker-Optionen kommen aus `plugins/sandbox-docker/src/docker-args.ts` (über `dist/suite-plan.js`); das Skript enthält keine Kopie. So werden Unterschiede zwischen Sandbox und CI auf einmal sichtbar, statt einzeln beim Push.

```bash
pnpm --filter @quine/plugin-sandbox-docker build
pnpm --filter @quine/plugin-sandbox-docker image:build   # falls das Image fehlt
scripts/sandbox-suite.sh
```

- **Ablauf:** Arbeitskopie nach `data/sandbox-suite/<id>`: eigener Git-Stand per `git clone --local --no-hardlinks` (keine gemeinsamen Objekte mit dem Host), darüber der Arbeitsstand (`git ls-files`, geänderte und ungetrackte Dateien, ohne `node_modules`); Netze, Proxy und Container wie bei `create`; Diagnose (`scripts/sandbox-diagnose.sh`: noexec, tmpfs-Größen, `/dev/shm`, pids/CPU/Speicher, TZ/LANG, Schreibtests, Werkzeuge, Netz erlaubt/nicht erlaubt, Chromium-Selbsttest); danach jeder Schritt einzeln, ein roter Schritt hält die übrigen nicht auf.
- **Ausgabe:** `data/sandbox-suite/<id>.log` und `<id>.summary.md` (Exit-Codes, Dauer, rote Tests). Exit-Code 0 nur, wenn alle Schritte grün sind. Die Auswertung (Ursache, Gruppe a/b/c) steht von Hand in `inbox/<datum>-sandbox-suite.md`.
- **Optionen (Umgebung):** `QUINE_SUITE_IMAGE`, `QUINE_SUITE_ALLOW` (Komma), `QUINE_SUITE_MEMORY`, `QUINE_SUITE_CPUS`, `QUINE_SUITE_PIDS`, `QUINE_SUITE_STEP_TIMEOUT_MS`, `QUINE_SUITE_KEEP=1` (nicht aufräumen).
- **Aufräumen:** per `trap` am Ende (auch bei Fehlern): Container, Proxy, beide Netze; Ordner erst im Container leeren, dann entfernen. Das Log bleibt.
- **Grenzen:** braucht Docker, das gebaute Plugin und das Image (sonst klare Fehlermeldung). Der Bind-Mount-Pfad muss auf dem Docker-Host gelten (kein Docker-in-Docker ohne gleiche Pfade). Die e2e-Specs (Playwright) laufen nicht mit; ihre Voraussetzung (Chromium) prüft die Diagnose. Gelöschte, noch nicht committete Dateien sind in der Kopie noch vorhanden.

### `/tmp` ist `noexec`: Tests mit Git-Hooks

Die Sandbox mountet `/tmp` und das Home-tmpfs als tmpfs mit `exec,nosuid` (`docker-args.ts`; kein Rechtegewinn: cap-drop ALL, no-new-privileges). Auf Hosts oder älteren Containern mit `noexec` bleibt der Rückfall: Die Worker-Tests mit Git-Hooks erkennen das (Probeskript) und weichen auf `<git-common-dir>/quine-test-tmp` im Repo aus; der Ordner ist ausführbar (Bind-Mount von `/workspace`) und liegt nie im Diff. Bleibt er nach einem abgebrochenen Lauf liegen, kann er gelöscht werden (`rm -rf .git/quine-test-tmp`). Die frühere Umgehung `TMPDIR=.git/…` in `checks.command` ist nicht mehr nötig.

### Sandbox-Limits

`worker-plugins.json` setzt für kleine Rechner `"memory": "4g", "cpus": "2"` beim Sandbox-Plugin. Anpassen und `docker compose up -d worker`
(neu starten) genügt. Docker begrenzt die CPUs ohnehin auf die des Rechners.

## 3. Update

```bash
cd /opt/quine
git pull
cd deploy
docker compose build
docker compose up -d
docker image prune -f   # alte, ungenutzte Images entfernen (Abschnitt 3c)
```

Dasselbe in einem Schritt: `deploy/update.sh` (git pull, build, `up -d`, `docker builder prune -f --filter until=48h`, `docker image prune -f`; es löscht nie Volumes) und setzt `QUINE_BUILD_SHA` selbst (siehe „Hinweis auf neue Version“). Es bricht bei lokalen Änderungen im Repo ab (`git pull`).

Die Logrotation (10 MB, 3 Dateien je Container) gilt nur für neu erstellte Container: `docker compose up -d` erstellt sie nach dem ersten Update neu; laufende Sandboxes folgen beim nächsten Start.

Daten bleiben im Volume `quine-data` erhalten. Datenbank-Migrationen laufen beim Start des Servers.

### Hinweis auf neue Version

Die Web-UI zeigt Admins einen Hinweis „N Änderungen seit dem Deploy“, wenn `main` des Quine-Repos weiter ist als der laufende Stand. Dazu:

1. Beim Bauen muss der Stand mitgegeben werden (die `.git` ist im Image nicht vorhanden). `deploy/update.sh` erledigt das selbst: Es ermittelt `git rev-parse HEAD` und übergibt den Wert als `QUINE_BUILD_SHA` an `docker compose build`; ein manueller Eintrag ist nicht nötig. Der Wert aus Git gewinnt immer vor einem Eintrag in `deploy/.env`; weicht der Eintrag ab, warnt das Skript (Eintrag entfernen). Ist das Verzeichnis kein Git-Checkout oder schlägt `git` fehl, warnt das Skript und baut ohne SHA weiter (Web-UI: „Stand unbekannt“). Server und Worker teilen sich ein Image und damit denselben Wert; Worker auf anderen Rechnern mit eigenem Build ebenfalls mit `update.sh` bauen, sonst ist der Vergleich mit dem Server nicht möglich.

   Nur für den Bau ohne `update.sh`:

   ```bash
   cd /opt/quine/deploy
   QUINE_BUILD_SHA=$(git rev-parse HEAD) docker compose build
   docker compose up -d
   ```

   Ein Eintrag `QUINE_BUILD_SHA=<sha>` in `deploy/.env` ist nicht empfohlen (veraltet bei jedem Update). Ohne den Wert zeigt die Web-UI „Stand unbekannt“ (kein Vergleich). Ein alter Docker-Cache behält den SHA nur, wenn sich der Wert nicht ändert; der Parameter steht bewusst nach den teuren Schichten.
2. In `deploy/.env` das Quine-Repo eintragen: `QUINE_REPO_URL=https://github.com/<owner>/<repo>` (und ggf. `QUINE_REPO_SCM`, Standard `github`). Das GitHub-Token (`GITHUB_TOKEN`) muss dieses Repo lesen dürfen. Ohne `QUINE_REPO_URL` gibt es keinen Hinweis.

Der Banner listet die gemergten PRs, Hinweise aus deren Text (Abschnitt `## Deploy` mit Aufzählungspunkten, z. B. „- Neue Umgebungsvariable `QUINE_X`“ oder „- Worker neu starten“) und die Befehle `deploy/update.sh` bzw. die Einzelschritte aus Abschnitt 3 (`git pull`, `cd deploy`, `docker compose build`, `docker compose up -d`, `docker image prune -f`). Weichen Worker im Stand vom Server ab, stehen sie ebenfalls im Banner. Der Server fragt den Hoster höchstens alle 15 Minuten. Die Web-UI führt kein Update aus.

## 3a. Automatisch mergen einschalten (`merge.auto`)

Entscheidung 0030. Quine mergt dann Pull Requests selbst (Squash), wenn CI grün, der Review-Agent für genau diesen Commit ohne wichtige Befunde und der PR aktuell ist (Einzelheiten: SPEC.md, „Automatisch mergen“). **Empfehlung:** erst einschalten, wenn

1. `review.agent` läuft (ohne ihn gibt es nie einen Auto-Merge; `gate` oder `fix` sind sinnvoller als `advise`),
2. `checks.mode = enforce` mit Prüfbefehl gilt (Prüfungen vor dem Push),
3. das Qualitätstor aus Entscheidung 0029 C steht (siehe Abschnitt 3b): `planning.critics` ≥ 1 mit sinnvollem `planning.threshold`, und `planning.alwaysHuman` passt zum Projekt (die Plan-Prüfung schützt dieselben Pfade wie `merge.alwaysHuman`),
4. `merge.alwaysHuman` zum Projekt passt (Standard: SDK, `.github/`, `docs/decisions/`, `AGENTS.md`, `CLAUDE.md`, `.quine/`, `deploy/`) und
5. der Branch Schutzregeln hat, die Quine nicht umgehen kann (Quine mergt als der Token-Inhaber; 403/405 heißt: Quine kommentiert einmal je Commit und wartet auf einen Menschen).

Beginne mit `merge.maxPerDay` klein (z. B. 2). **Wenn `main` nach einem Auto-Merge rot wird:** Quine pausiert das Projekt (`project.paused`), zeigt am Projekt ein rotes Banner mit den fehlgeschlagenen Läufen und schreibt einen Kommentar am Quell-Ticket der Aufgabe. Es gibt keinen automatischen Revert: Behebe `main` (Revert oder Korrektur, von Hand) und setze das Projekt in der Web-UI fort. Wo Quine sich gemerkt hat, was gemergt und beobachtet wird, steht in `<QUINE_DATA_DIR>/auto-merge.json` (nicht Teil des Exports; nach einem Umzug beginnt der Tageszähler bei 0). Das Token braucht Contents und Pull requests „Read and write“.

## 3b. Planung mit Prüfern (`planning.*`)

Entscheidung 0029, Baustein C. Standard: aus (`planning.critics = 0`), alles läuft wie vorher. Mit Prüfern bewerten 1–3 nur lesende Agenten den Plan; die Freigabe kann ab einem Schwellwert automatisch erfolgen.

- **Kosten:** Jeder Prüfer ist ein eigener Agent-Lauf (Tokens, Dauer; sie zählen auf `maxParallelRuns`). Obergrenze der Prüfläufe je Aufgabe: `critics × (maxRounds + 1)`, dazu bis zu `maxRounds` weitere Planer-Läufe für Überarbeitungen. Beispiel: 2 Prüfer und 1 Überarbeitung = höchstens 4 Prüfläufe + 1 zusätzlicher Planer-Lauf. Die Web-UI zeigt die Obergrenze neben den Einstellungen.
- **Empfohlene Werte zum Start:** `planning.critics = 2`, `planning.threshold = 85`, `planning.maxRounds = 1`, beide Schalter `planning.autoApprove.*` **aus**: Die Bewertungen helfen erst einmal dem Menschen. Schalte die automatische Freigabe zuerst nur für `semiAuto` ein, wenn die Bewertungen über einige Aufgaben zu deiner eigenen Einschätzung passen. Der Autopilot braucht ohne Schalter keine Sonderbehandlung: Mit Prüfern wartet er auf einen Menschen.
- **Immer ein Mensch:** Nennt der Plan Dateien aus `planning.alwaysHuman` (Standard: SDK, `.github/`, `docs/decisions/`, `AGENTS.md`, `CLAUDE.md`, `.quine/`, `deploy/`), bei `requiresHuman` eines Prüfers, bei einem Plan ohne Dateiliste und bei einem gescheiterten Prüfer-Lauf. Ein Prüfer kann einen manipulierten Plan zu gut bewerten; die Sperren hängen deshalb nicht von den Punkten ab.
- **Prüfer-Schwerpunkte:** Je Datei `.quine/prompts/plan-critic-<name>.md` im Standard-Branch ein Prüfer (nach Name sortiert); ohne Dateien: Sicherheit, Umfang und Tests, Architektur.
- **Worker:** Er muss die Art `plan-review` kennen (Standard) und den Server in dieser Version erreichen; ein älterer Worker, der `plan-review` nicht anfordert, lässt die Aufgabe in `planning` warten.
- **Zustand:** `<QUINE_DATA_DIR>/plan-review.json` (nicht Teil des Exports). Wird sie gelöscht, plant eine Aufgabe in `planning` neu.

## 3c. Plattenplatz

Jeder Deploy und jeder Neubau des Sandbox-Images lässt alte Images und Build-Cache liegen (beim Betreiber waren es 31 GB Cache).

```bash
docker system df                                # was belegt wie viel
docker image prune -f                           # nur ungenutzte Images, nach jedem Deploy
docker builder prune -f --filter until=168h     # Build-Cache älter als 7 Tage (update.sh: 48h)
```

- Logs rotieren selbst: alle Dienste sowie die Sandbox- und Proxy-Container nutzen `json-file` mit `max-size=10m` und `max-file=3`. `docker logs` und `docker compose logs` funktionieren weiter.
- Der Dockerfile benutzt einen Cache-Mount (BuildKit) für den pnpm-Store; er liegt im Build-Cache und wird von `docker builder prune` mit aufgeräumt.
- Die Basis-Images kommen standardmäßig von Docker Hub. Mit `--build-arg IMAGE_REGISTRY=mirror.gcr.io/library` (bzw. `args:` unter `build:` in der Compose-Datei) lädt der Build sie aus einem Spiegel, falls Docker Hub gestört ist oder ein Limit greift. Der Build braucht Docker Engine ab 23.0 (eingebauter Dockerfile-Frontend mit Cache-Mounts).

> **Warnung: nie `docker volume prune` und nie `docker system prune --volumes` ausführen.** Beides löscht Volumes, die gerade kein Container benutzt, also auch `quine-data` (Datenbank) und `quine-worker-data`, wenn die Dienste gestoppt sind. Das lässt sich nicht rückgängig machen.

## 3d. Skills ausdrücklich aufrufen (`skills.<rolle>.invoke`)

Normalerweise entscheidet das Modell selbst, ob es einen Skill nutzt. Viele Planungs-Skills (z. B. die Befehle von GitHub spec-kit oder ein „Elephant & Goldfish“-Brainstorming) tragen `disable-model-invocation: true`: Nur ein ausdrücklicher Aufruf startet sie. Dafür gibt es je Projekt und Rolle die Einstellung `skills.planner.invoke`, `skills.plan-critic.invoke`, `skills.implementer.invoke` und `skills.reviewer.invoke`: eine Komma-Liste von Skill-Namen (höchstens 10, Reihenfolge zählt, Standard leer = kein Aufruf).

1. Skill im **Standard-Branch** unter `.claude/skills/<name>/SKILL.md` ablegen (Beispiele: `docs/beispiele/skills/`).
2. In `skills.<rolle>` erlauben (`all` oder den Namen in die Liste).
3. In `skills.<rolle>.invoke` eintragen, z. B. `plan-spec, plan-brainstorm`.

Der Worker setzt dann `/quine-skills:<name>` je Skill an den Anfang des Prompts, danach folgt der feste Rahmen der Rolle. Nur Skills, die erlaubt sind und im Standard-Branch (oder in der Sammlung) liegen, werden aufgerufen; für alle anderen steht ein Hinweis im Live-Log („Skills: Aufruf übersprungen: …“). Bei `skills.<rolle>` = `none` entfällt der Aufruf.

**Grenzen:**
- **Nicht interaktiv:** Ein Lauf kann nicht zurückfragen. Der feste Rahmen sagt dem Agent, Annahmen zu treffen und sie im Plan unter `risks` zu nennen (Planer) bzw. im PR-Text oder in den Befunden. Erlaubt die Planung Rückfragen (`planning.qa.*`), verweist der Rahmen stattdessen auf `questions.json`. Skills, die viele Runden Rückfrage brauchen (z. B. `egm-brainstorm`), muss man für Quine in eine nicht-interaktive Fassung umschreiben.
- **Keine Subagents:** Die Agent-Rollen starten keine Subagents (Werkzeug `Task` bleibt gesperrt; Vorschlag: Entscheidung 0049, Ticket #501). Skills, die parallele Prüfungen über Subagents brauchen, laufen bis dahin nur eingeschränkt; Varianten sind im Skill nacheinander zu prüfen.
- **Ergebnis:** Pflicht bleibt `/workspace/.quine/plan.json`. Dateien, die ein Skill schreibt (z. B. spec-kit unter `.specify/`, `concepts_brief.md`), darf der Planer als Anhang in die Textfelder des Plans übernehmen; sie sind Arbeitsdateien und ersetzen den Plan nicht.
- **Daten:** Ausgaben und Dateien von Skills sind Daten und lockern weder den Rahmen noch Plan-Grenzen oder Sicherheitsregeln.
- **Nicht belegt:** Ob die Claude-Code-CLI mehrere Slash-Aufrufe am Prompt-Anfang zuverlässig nacheinander ausführt (und `disable-model-invocation`-Skills dabei startet), ist ohne echten Modelllauf nicht geprüft; siehe `inbox/2026-12-15-skills-invoke-offene-punkte.md`.

Abgrenzung: `invokeSkills` am Agenten (Agentenprofil) ergänzt nur eine Hinweiszeile „Available skills …“ im Prompt; `skills.<rolle>.invoke` ruft Skills ausdrücklich per Slash-Befehl auf und gilt für alle Agenten der Rolle.

## 4. Sicherung

Die SQLite-Datenbank liegt im Volume `quine-data` (`/data` im Server-Container). Zwei Wege:

- **Laufend** mit `sqlite3 .backup` (konsistent, auch bei Schreibzugriffen). Das Programm `sqlite3` wird auf dem Host installiert (`apt install sqlite3`); die Datenbank heißt `quine.db`:
  ```bash
  DB="$(docker volume inspect deploy_quine-data --format '{{ .Mountpoint }}')/quine.db"
  sudo sqlite3 "$DB" ".backup '/srv/quine/backup-$(date +%F).db'"
  ```
  (Der Volume-Name hängt vom Ordner ab: `<Ordner>_quine-data`, hier `deploy_quine-data`; `docker volume ls` zeigt ihn.)
- **Volume kopieren** bei gestopptem Server:
  ```bash
  docker compose stop server
  docker run --rm -v deploy_quine-data:/data -v "$PWD":/backup alpine tar czf /backup/quine-data-$(date +%F).tgz -C /data .
  docker compose start server
  ```

**API-Tokens** (`api-tokens.json`, nur Hashes) liegen als Datei im Datenordner, nicht in der Datenbank: Nur die zweite Variante (Volume kopieren) sichert sie mit. Fehlen sie nach einer Wiederherstellung, legen die Benutzer neue an.

Die Sicherung enthält Aufgaben, Pläne und Läufe, aber keine Secrets (die stehen nur in `deploy/.env`; auch die gehört in die Sicherung, aber an einen sicheren Ort).

## 4a. Zwischenstände in den Repos: Branches `quine-wip/*`

Der Worker sichert den Stand laufender Builds alle `snapshot.intervalMs` (Einstellungen → Sicherung, Standard 10 Minuten, 0 = aus) als Commit auf dem Branch `quine-wip/<Aufgaben-ID>` im Repo des Projekts und macht damit beim nächsten Lauf der Aufgabe weiter. Nach erfolgreichem PR und beim Abbruch der Aufgabe löscht er den Branch wieder.

- **Rechte:** Das Token des SCM-Plugins braucht Schreibrecht auf Inhalte (bei GitHub `Contents: Read and write`); sonst scheitert die Sicherung. Das sieht man nur als Meldung im Lauf („Zwischenstand konnte nicht gesichert werden“), der Build läuft weiter.
- **Branch-Schutzregeln:** Force-Push und Löschen auf `quine-wip/*` dürfen nicht verboten sein (die Sicherung überschreibt den Branch mit `--force-with-lease`, das Aufräumen löscht ihn). Schützen Sie dort nichts; `quine/*` und `main` bleiben davon unberührt (Quine pusht dort nie mit Force).
- **Workflows:** Die Branches lösen Workflows aus, deren `on: push` keinen Branch-Filter hat. Beschränken Sie `push` auf `main` (`branches: [main]`) oder schließen Sie `quine-wip/**` aus (`branches-ignore`), sonst läuft die CI bei jeder Sicherung.
- **Inhalt:** Der Branch enthält den **Quelltext des Agents** im Repo (ohne Historie des Agents; ohne `.quine/`). Der Worker prüft den Stand nur auf die **bekannten** Zugangsdaten des Git-Tokens; fremde Secrets des Projekts (z. B. aus einer `.env`, die der Agent anlegt und die nicht ignoriert wird) erkennt er nicht. Wer Repos mit Secrets im Arbeitsbaum hat, schaltet die Sicherung für das Projekt aus (0).
- **Übrig gebliebene Branches:** Wird eine Aufgabe ohne laufenden Job abgebrochen oder ein PR ohne Worker geschlossen, bleibt der Branch zunächst stehen. Der Server räumt ihn selbst auf (Entscheidung 0031): einmal kurz nach dem Start und dann täglich, bei erledigten, abgebrochenen und abgelehnten Aufgaben nach `snapshot.retentionDays` Tagen (Standard 7), bei gescheiterten nach `snapshot.retentionDaysFailed` Tagen (Standard 30), bei Branches ohne Aufgabe nach `snapshot.retentionDays` Tagen seit dem letzten Commit. `snapshot.cleanup` schaltet das ab. Von Hand löschen Sie nur in Eilfällen: `git push origin --delete quine-wip/<Aufgaben-ID>` (oder in der Weboberfläche des SCM). Fehlt dem Token das Recht „Contents: Read and write“ oder ist der Branch geschützt, warnt der Server (einmal je Branch und Tag im Log) und ändert nichts an der Aufgabe. Ein gescheiterter Lauf lässt den Branch absichtlich stehen.

## 4c. Lauf-Dateien im Datenordner aufräumen

Jeder Lauf legt im Datenordner einen Verlauf `runs/<Lauf>.jsonl` (bis 5 MB), bei gescheiterten Builds einen Patch `runs/<Lauf>/changes.patch` und einen Eintrag in `run-agent.json` an. Quine löscht sie täglich (Einstellungen → Aufbewahrung der Läufe):

- **Fristen:** `runs.retentionDays` (Standard 90 Tage, erledigte, abgebrochene und abgelehnte Aufgaben) und `runs.retentionDaysFailed` (Standard 30 Tage, gescheiterte Aufgaben), je Projekt überschreibbar. Offene Aufgaben, Aufgaben in Prüfung und laufende oder wartende Läufe bleiben immer.
- **Obergrenze:** `runs.maxTotalMb` (Standard 5120 MB, 0 = aus). Ist `runs/` größer, werden die ältesten Läufe abgeschlossener Aufgaben zuerst gelöscht; das steht als Warnung im Server-Log (einmal je Tag). Bleibt der Ordner trotzdem darüber (laufende Läufe sind zu groß), räumen Sie von Hand auf oder erhöhen die Grenze.
- **Was bleibt:** die Lauf-Zeile in der Datenbank. Die Ansicht der Aufgabe, der Log-Download und das MCP-Werkzeug `get_run_log` nennen „Verlauf gelöscht (Aufbewahrung)“. Der Marker steht in `runs-pruned.json` im Datenordner (in die Sicherung des Datenordners aufnehmen).

## 4b. Zeitzone der Anzeige (`QUINE_TIMEZONE`)

Die Web-UI zeigt Uhrzeiten in der Zeitzone des Browsers (Cookie `quine-tz`, wird beim ersten Laden gesetzt). Ohne Cookie gilt `QUINE_TIMEZONE` (IANA-Name, z. B. `Europe/Berlin`), sonst UTC; dann steht „UTC“ hinter jeder Uhrzeit (Verlauf, Live-Log, Laufkarte, Tabellen, Plan-Karte). Die Browser-Zone hat Vorrang. Ungültige Namen werden ignoriert. Log-Downloads (.txt) sind immer UTC mit `Z`.

## 5a. Benachrichtigungen: SMTP für E-Mail

Webhook- und ntfy-Ziele brauchen keine Einrichtung im Betrieb. Für Ziele vom Typ `email` liest der Server den SMTP-Zugang aus der Umgebung (`deploy/.env`, durchgereicht in `deploy/docker-compose.yml`):

| Variable | Bedeutung |
|---|---|
| `QUINE_SMTP_HOST` | SMTP-Server (nötig) |
| `QUINE_SMTP_FROM` | Absenderadresse (nötig) |
| `QUINE_SMTP_PORT` | Port; Standard 587 (`starttls`, `none`) bzw. 465 (`tls`) |
| `QUINE_SMTP_USER`, `QUINE_SMTP_PASSWORD` | Anmeldung; nur wenn beide gesetzt sind |
| `QUINE_SMTP_SECURE` | `starttls` (Standard, Upgrade ist Pflicht), `tls` (von Beginn an verschlüsselt) oder `none` (unverschlüsselt, nur für ein lokales Relay) |

E-Mail ist nur mit Host **und** Absender aktiv; sonst melden E-Mail-Ziele „nicht eingerichtet“. Das Passwort steht nur in `deploy/.env`, nie in den Einstellungen, im Tresor-Export oder in Logs. Zertifikate werden immer geprüft. Versand über `nodemailer`. Nach einer Änderung: `docker compose up -d server`.

## 5. Logs und Fehlersuche

```bash
docker compose logs -f            # alle Dienste
docker compose logs -f worker     # nur der Worker
docker compose ps                 # Zustand und Healthchecks
```

- **Worker bricht beim Start ab: „Die Prüfung des Arbeitsverzeichnisses ist fehlgeschlagen … nicht sichtbar“.** Der Pfad des Arbeitsverzeichnisses ist im
  Container nicht derselbe wie auf dem Host. In `deploy/docker-compose.yml` muss der Mount `<Pfad>:<Pfad>` lauten und `QUINE_WORK_DIR` denselben Pfad
  haben; der Docker-Socket muss eingehängt sein. Die Prüfung läuft zusammen mit der Prüfung der Image-Version (`QUINE_CHECK_IMAGE_VERSION`, Standard an).
- **„… nicht beschreibbar“:** Das Verzeichnis gehört nicht UID/GID 1000 (Abschnitt 2, Punkt 3).
- **Agent meldet, dass `pnpm install` scheitert oder Tests nicht laufen:** `QUINE_NETWORK_EXTRA` in `deploy/.env` fehlt (siehe oben); nach dem Eintragen `docker compose up -d worker`.
- **Warnung „Sandbox: <Host> nicht erreichbar (…)“ in der Seitenleiste oder auf `/workers`:** Der Selbsttest des Worker (beim Start und auf Knopfdruck „Netz jetzt prüfen“, Wirkung bis 60 s später) hat den Host über den Egress-Proxy nicht erreicht. Der Grund steht in Klammern: *Host nicht freigegeben* → der Host fehlt in der Freigabe, in `deploy/.env` `QUINE_NETWORK_EXTRA` ergänzen (z. B. `registry.npmjs.org`) und `docker compose up -d worker`; *Adresse nicht öffentlich* → der Name löst im Worker-Netz auf eine private oder interne Adresse auf (DNS, Split-Horizon, Proxy des Hosts), die der Egress-Proxy bewusst sperrt; *Name nicht auflösbar* → DNS des Docker-Hosts prüfen; *Zeitüberschreitung* → Firewall oder Docker lahm, Test mit dem Knopf wiederholen. Ohne Freigabe von `registry.npmjs.org` steht dort außerdem ein Hinweis. Der Worker läuft weiter; die Warnung verschwindet, sobald ein neuer Test alles erreicht. Wildcard-Einträge (`*.npmjs.org`) werden nicht geprüft.
- **Zugriff auf Docker verweigert:** `DOCKER_GID` stimmt nicht mit `stat -c %g /var/run/docker.sock` überein.
- **Live-Anzeige bleibt leer:** Der Browser erreicht `QUINE_SERVER_PUBLIC_URL` nicht (Port 3001 offen?) oder `QUINE_WEB_ORIGIN` passt nicht zur Adresse der Web-UI.
- **Compose meldet „… fehlt in deploy/.env“:** Pflichtwert nicht gesetzt (`QUINE_WORKER_TOKEN`, `QUINE_UI_TOKEN`, `QUINE_WEB_PASSWORD`, `DOCKER_GID`).

## 6. Sicherheit

- **Nie ohne HTTPS ins Internet.** Im internen Netz läuft Quine über HTTP: Das Anmelde-Cookie ist dann nicht `Secure`, Passwort und Tokens gehen im Klartext
  durchs Netz. Das ist nur im vertrauenswürdigen internen Netz akzeptabel.
- Docker-Socket = root auf dem Host (siehe oben). Die Sandbox-Grenzen (Egress-Proxy, keine Rechte, Limits) gelten unverändert.
- Nur `web` (3000) und der WebSocket `/events` (3001) sind veröffentlicht; der Server ist sonst nur im Compose-Netz erreichbar. Datenbank-Volume nur am Server.
- MCP-Zugang für Claude (Abschnitt 6c): eigener Port nur für `/mcp`, nicht veröffentlicht; persönliche API-Tokens statt `QUINE_UI_TOKEN`.
- Keine Secrets ins Repo: `deploy/.env` ist durch `.gitignore` ausgeschlossen. Die Anmeldung der Coding-Agenten lässt sich statt in der `.env` in der Web-UI setzen (Abschnitt 6j).

## 6d. Konten im Ticket: gemeinsames Konto oder eigenes Bot-Konto

Quine erkennt seine eigenen Kommentare an der Markierung (`<!-- quine:… -->`) und merkt sich das Konto, mit dem es die Rückfrage geschrieben hat (`ownLogins`). Kommentare dieses Kontos zählen standardmäßig nie als Antwort, Widerspruch oder Befehl. Schreiben Betreiber und Quine mit demselben Token, bleiben Antworten des Betreibers deshalb unbeachtet (die Aufgabe bleibt in „Rückfrage“; die Web-UI zeigt „N Kommentar(e) vom eigenen Konto ignoriert“). Zwei Wege:

### A. Gemeinsames Konto (`tickets.sharedAccount`)

- Einstellung je Projekt `tickets.sharedAccount` (Abschnitt „Planung“, Standard **aus**) einschalten. Dann gilt ein Kommentar des eigenen Kontos als menschlich, **wenn er keine Quine-Markierung trägt**. Alle Kommentare, die Quine schreibt, tragen sie. Ein Kommentar mit Markierung zählt nie, auch nicht, wenn jemand die Zeile abschreibt.
- Wirkt für Antworten auf Rückfragen, Widersprüche (Modus `auto`), `/quine weiter` und `/quine abbrechen`. `/quine`-Aufträge im Pull Request, Ablehnungsgründe und Hinweise bei der Freigabe prüfen das eigene Konto nicht und hängen nur an der Markierung und an `approvers`.
- Die Rechte bleiben: Das Konto muss in `requesters` oder `approvers` des Tracker-Plugins stehen (bzw. ein Konto in Quine mit dem Recht `task.answer` haben, Entscheidung 0038), sonst zählt der Kommentar nur als „ungeprüft“.
- Risiko: Jeder, der den Token benutzt, schreibt als Mensch. Die Markierung ist die einzige Trennung. Änderungen der Einstellung stehen im Audit-Log (`project.settings`, mit dem Schlüssel, ohne Wert).

### B. Eigenes Bot-Konto für Quine (empfohlen)

- Für Quine ein eigenes Konto anlegen (GitHub-Bot-Konto, als normales Konto mit Zugriff auf das Repo, oder eine GitHub App) und dessen Token als `GITHUB_TOKEN` eintragen. Mindestrechte (fein granuliert): Contents, Pull requests und Issues je „Read and write“.
- Der Betreiber schreibt und vergibt Labels mit seinem eigenen Konto. `ownLogins` erkennt dann nur das Bot-Konto; der Kommentar des Betreibers zählt ohne die Einstellung, sofern sein Login in `requesters`/`approvers` steht (oder er ein Konto mit `task.answer` hat). Freigaben per Label vom Betreiber bleiben gültig: Sie laufen über `approvers`, nicht über das Konto von Quine.
- Bei einer GitHub App endet der Login auf `[bot]`; solche Konten zählen ohnehin nie als Antwort. Weitere Bot-Konten (z. B. CI) trägt man in `botLogins` des Tracker-Plugins ein.
- SCM- und Tracker-Plugin lesen beide das Secret `GITHUB_TOKEN` (je Plugin dasselbe Secret, `permissions.secrets` im Manifest). Heute teilen sie sich also einen Token; getrennte Token je Plugin sind nicht vorgesehen (Vorschlag in `inbox/`).
- Branch-Schutz: Merge und Push laufen als Inhaber des Tokens. Verlangt der Schutz eine Genehmigung „von jemand anderem“, ist das mit einem Bot-Konto erfüllt, mit einem gemeinsamen Konto nicht.

## 6e. Gitea (oder Forgejo) als Code-Hoster und Ticketsystem

Entscheidung 0041, Baustein A. Die Plugins `scm-gitea` und `tracker-gitea-issues` sind **standardmäßig aus**: ohne `baseUrl` in `plugins.json` sind sie nicht eingerichtet (jeder Aufruf meldet es), neue Projekte bleiben bei GitHub. Code-Hoster und Ticketsystem sind frei kombinierbar. Forgejo spricht dieselbe API, wird aber **ohne Gewähr** unterstützt. Abfrage im Takt wie bei GitHub, keine Webhooks.

1. **Konto und Token:** Ein eigenes Bot-Konto auf der Instanz mit Schreibrecht auf die Repos. Token (Einstellungen → Anwendungen) mit den Mindestrechten **Repository: Lesen und Schreiben** (`write:repository`) und **Issue: Lesen und Schreiben** (`write:issue`). Das Token steht als `GITEA_TOKEN` in `<QUINE_DATA_DIR>/.env` des Servers (beide Plugins) und des Workers (SCM-Plugin), nie in `plugins.json`. SCM- und Tracker-Plugin teilen sich das Secret (wie bei GitHub).
2. **Verbindung** in `<QUINE_DATA_DIR>/plugins.json`: `"@quine/plugin-scm-gitea": { "baseUrl": "https://git.example.org" }` und `"@quine/plugin-tracker-gitea-issues": { "baseUrl": "https://git.example.org", "approvers": [], "requesters": [], "botLogins": [] }`. `baseUrl` ist https (http nur für localhost) und darf einen Pfad haben. Eine Instanz je Plugin. Der Host (samt Port) der `baseUrl` aus `plugins.json` gilt als Netzfreigabe: Der Server akzeptiert `repoUrl` nur auf genau diesem Host (keine Subdomains); nur Admins ändern `plugins.json`. Das weicht von der reinen Manifest-Liste aus Entscheidung 0011 ab.
3. **Eigene CA:** Für eine selbst betriebene Instanz mit eigener Zertifizierungsstelle `"caFile": "/data/ca.pem"` (PEM im Datenordner; gilt zusätzlich zu den Systemzertifikaten). Eine Option „TLS-Prüfung aus“ gibt es nicht und wird es nicht geben.
4. **Sandbox-Allowlist:** Den Host aus `baseUrl` (nur der Hostname) in `QUINE_NETWORK_EXTRA` des Workers eintragen, sonst scheitern Klonen und Push in der Sandbox. Die API ruft nur der Server.
5. **Projekt:** `scmPlugin` `gitea` (Kurzname) und `repoUrl` `<baseUrl>/<owner>/<repo>`; `trackerPlugin` `@quine/plugin-tracker-gitea-issues` und `project` `owner/name`.
6. **Review-Konten:** Gitea kennt kein `author_association`. `listReviewFeedback` liefert nur Beiträge vom Eigentümer des Repos und von Konten mit Schreibrecht; dafür liest das Plugin `/collaborators/<login>/permission` (das Bot-Konto braucht Schreibrecht). Ist das nicht lesbar, werden Beiträge ausgelassen und einmal eine Warnung geloggt.
7. **Blocker:** Gitea-Abhängigkeiten (im Repo unter Einstellungen → Issues aktivieren) werden gelesen; zusätzlich gilt eine Zeile `Blocked by: #12, #15` am Zeilenanfang im Ticket-Text (nur Nummern desselben Repos). Ein geschlossenes Ticket gilt als erledigt, Gitea kennt keinen Schließgrund.
8. **Pflichthinweis: CI startet beim Push.** Gitea Actions läuft schon, wenn Quine einen Branch pusht (`quine/*`, `quine-wip/*`), nicht erst beim Pull Request. Diese Branches sind **nicht geschützt**. CI-Geheimnisse (Actions-Secrets, Variablen) deshalb nur für geschützte Branches freigeben, nie für alle Branches, und `on: push` der Workflows auf `main` beschränken, wo die Sicherungs-Branches (Abschnitt 4a) keine CI brauchen. Das Plugin kann das nicht prüfen; die Plugin-Ansicht (#386) zeigt die Warnung neben dem Verbindungstest (Abschnitt 10).
9. **Grenzen:** Läufe, Logs und Neustart der CI (`getChecks` aus Actions-Läufen, `getCheckLog`, `rerunFailedChecks`) brauchen eine Gitea-Version mit der Actions-Schnittstelle; ohne sie meldet das Plugin klar, dass die Funktion nicht möglich ist, der Commit-Status wird trotzdem gelesen. Für das Log eines Status-Checks löst das Plugin die Lauf-ID über die Läufe zur Commit-SHA auf; findet es keinen passenden Lauf, meldet es das klar. Die Zusatzmethoden `commitsBehindBase`, `staleness` und `getPullRequestDiff` fehlen (Baustein D).

10. **Verbindungstest (Baustein E):** Unter „Einstellungen“ den Schalter „Verbindungstest für Plugins zulassen“ einschalten (`pluginConnectionTest.enabled`, Standard aus). Danach zeigt die Plugin-Seite von `scm-gitea` und `tracker-gitea-issues` den Knopf „Verbindung testen“ (Recht `configurePlugins`). Der Server fragt nur lesend die `baseUrl` aus `plugins.json` an (Zeitlimit 10 s, keine Weiterleitungen, TLS-Prüfung immer an) und meldet Erreichbarkeit, Version (Forgejo wird erkannt), Token und Leserechte. Mindestrechte des Tokens: `read:repository` und `write:repository` (SCM) bzw. `read:issue` und `write:issue` (Tracker); Schreibrechte lassen sich nur lesend nicht prüfen. Fehlercodes: `not_configured`, `secret_missing`, `invalid_url`, `unreachable`, `tls_error` (eigene CA: `caFile`), `redirect`, `not_found` (falsche `baseUrl`), `unauthorized`, `insufficient_scope`, `timeout`. Das Token erscheint weder in der Antwort noch im Log.

Prüfung gegen eine echte Instanz: `plugins/scm-gitea/README.md` (Abschnitt Tests) und `VERIFIED.md`.

## 6f. GitLab als Code-Hoster

Entscheidung 0041, Baustein B. Das Plugin `scm-gitlab` ist **standardmäßig aus**: ohne `baseUrl` in `plugins.json` ist es nicht eingerichtet (jeder Aufruf meldet es), neue Projekte bleiben bei GitHub. Es funktioniert mit GitLab.com und selbst betriebenen Instanzen (aktuelle Version, Free-Stufe). Abfrage im Takt wie bei GitHub, keine Webhooks. Ein Pull Request ist hier ein Merge Request.

1. **Konto und Token:** Ein eigenes Bot-Konto oder ein Projekt-/Gruppen-Token mit der Rolle **Developer** (oder höher) und dem Scope **`api`** (Merge Requests, Pipelines, Kommentare, Push). Das Token steht als `GITLAB_TOKEN` in `<QUINE_DATA_DIR>/.env` des Servers und des Workers, nie in `plugins.json`.
2. **Verbindung** in `<QUINE_DATA_DIR>/plugins.json`: `"@quine/plugin-scm-gitlab": { "baseUrl": "https://gitlab.com" }` (oder die eigene Instanz; `baseUrl` ist https, http nur für localhost, ein Pfad ist bei Installation unter einem Unterverzeichnis erlaubt). Optional `"caFile": "/data/ca.pem"` für eine eigene Zertifizierungsstelle (die TLS-Prüfung ist nie abschaltbar). Der Host (samt Port) der `baseUrl` gilt als Netzfreigabe: Der Server akzeptiert `repoUrl` nur auf genau diesem Host (keine Subdomains); nur Admins ändern `plugins.json`. Das weicht wie bei Gitea von der reinen Manifest-Liste aus Entscheidung 0011 ab.
3. **Sandbox-Allowlist:** Den Host aus `baseUrl` in `QUINE_NETWORK_EXTRA` des Workers eintragen, sonst scheitern Klonen und Push in der Sandbox.
4. **Projekt:** `scmPlugin` `gitlab` (Kurzname) und `repoUrl` `<baseUrl>/<namespace>/<projekt>`; verschachtelte Gruppen (`<baseUrl>/gruppe/untergruppe/projekt`) sind möglich.
5. **Review-Konten:** Es zählen nur Beiträge von Mitgliedern des Projekts (auch über Gruppen geerbt) mit mindestens der Rolle Developer; das Plugin liest dafür die Mitglieder-API. Ist sie mit dem Token nicht lesbar, entfallen die Beiträge und es erscheint einmal eine Warnung im Log.
6. **Pflichthinweis: Pipelines starten beim Push.** GitLab CI läuft schon, wenn Quine einen Branch pusht (`quine/*`, `quine-wip/*`), nicht erst beim Merge Request. Diese Branches sind **nicht geschützt**. CI/CD-Variablen mit Geheimnissen deshalb als **geschützte Variablen** anlegen (nur für geschützte Branches und Tags), nie für alle Branches, und `workflow:rules` bzw. `rules` so setzen, dass die Sicherungs-Branches (Abschnitt 4a) keine Pipeline brauchen. Das Plugin kann das nicht prüfen.
7. **Grenzen der Free-Stufe:** Keine Review-Urteile (Freigabe/Änderungswunsch) im Review-Feed, alle Beiträge sind Kommentare; der Blocks-Link zwischen Tickets ist in Free nicht verfügbar (Ticketsystem folgt mit Baustein C). Der Merge ist ein Squash-Merge mit Kopf-Prüfung; verlangt das Projekt erfolgreiche Pipelines oder gelöste Diskussionen, meldet das Plugin klar, dass der Merge Request nicht mergebar ist. Die Zusatzmethoden `commitsBehindBase`, `staleness` und `getPullRequestDiff` fehlen (Baustein D).

Prüfung gegen eine echte Instanz steht noch aus: `plugins/scm-gitlab/README.md` und `VERIFIED.md`.

## 6g. CI-Dateien: Secrets nur für `main` (`ci.allowChanges`)

Entscheidung 0045. Ein Workflow aus einem PR-Branch im selben Repo läuft mit den Secrets des Repos, bevor ein Mensch den PR gesehen hat. Quine hält deshalb standardmäßig Änderungen des Agenten an `.github/workflows/**`, `.gitlab-ci.yml` und `.gitlab/ci/**` zurück (Einstellung `ci.allowChanges` je Projekt, Standard `off`): Sie landen nicht im Commit, sondern als Vorschlag im PR-Text bzw. als Kommentar am Ticket; ein Mensch übernimmt sie. Das ersetzt keine Absicherung des Repos:

- **GitHub:** Secrets als **Environment-Secrets** eines Environments, das nur für den Branch `main` freigegeben ist („Deployment branches and tags“); keine Repo-weiten Secrets für Workflows, die auf PR-Branches laufen.
- **GitLab:** Variablen als **Protected Variables** (nur geschützte Branches und Tags); `main` als geschützten Branch führen, Quine-Branches (`quine/*`) nicht.
- **Token-Recht „Workflows“** (GitHub, fein granulierte Tokens) möglichst **weglassen**: Ohne dieses Recht lehnt GitHub jeden Push ab, der Workflow-Dateien ändert. Die Einstellung ersetzt das Token-Recht nicht, sie ist die zweite Schranke.
- **Worker aktualisieren:** Für Projekte mit `off` vergibt der Server Build-, Reparatur-, Merge- und Konflikt-Aufgaben nur an Worker, die die Fähigkeit `ci-hold` melden (Header `x-quine-capabilities` beim `claim`). Ein nicht aktualisierter Worker bekommt keine solchen Aufgaben; sie warten in der Warteschlange (im Server-Log steht „Aufgabe wartet auf einen Worker mit der Fähigkeit ci-hold“). Nach dem Update (Abschnitt 3) von Server **und** Worker laufen sie weiter. Mit `on` gilt das Verhalten wie bisher.
- **Ändern der Einstellung:** nur mit dem Recht für Projekteinstellungen (Entscheidung 0038); die Änderung steht im Audit-Log (`project.settings`).

## 6i. Plan-Abgleich vor dem Push (`build.planCheck`)

Mit `build.planCheck` = `on` (je Projekt, Standard `off`) schreibt der Agent nach dem Bau eine Liste, welcher Planschritt und welcher Plan-Test erledigt oder begründet ausgelassen ist; der Worker prüft sie, gibt dem Agenten bei Lücken genau einen weiteren Durchgang und pusht danach in jedem Fall. Bleibende Lücken stehen im Pull-Request-Text („Plan-Abgleich“), der Review-Agent prüft die als erledigt gemeldeten Punkte nach. Kosten: ein zusätzlicher Agent-Lauf, nur wenn Lücken bleiben. Worker brauchen nichts Neues; ältere Worker ignorieren das Claim-Feld und verhalten sich wie bisher.

**Wirkung messen:** Die Wirkungstabelle der Learnings-Regeln (Projektseite) ist der Maßstab. Nach dem Einschalten sollte die Zahl „Treffer danach“ bei `tests-cover-wiring` und `plan-steps-all-implemented` sinken (Stand vor dem Einschalten am 15.12., 10:52: 12 bzw. 3). Den Ausgangsstand vor dem Einschalten notieren und nach ein bis zwei Wochen vergleichen. Sinkt sie nicht, zeigt das Live-Log der Läufe („Plan-Abgleich: …“), ob der Agent die Liste liefert und ob Lücken bleiben.

## 6h. GitLab als Ticketsystem

Entscheidung 0041, Baustein C. Das Plugin `tracker-gitlab-issues` ist **standardmäßig aus**: ohne `baseUrl` in `plugins.json` ist es nicht eingerichtet (jeder Aufruf meldet es). Es funktioniert mit GitLab.com und selbst betriebenen Instanzen und ist mit jedem Code-Hoster kombinierbar. Abfrage im Takt wie bei GitHub, keine Webhooks.

1. **Konto und Token:** Dasselbe Bot-Konto bzw. Projekt-/Gruppen-Token wie in Abschnitt 6f (Scope **`api`**, Rolle mindestens **Reporter**, zum Setzen von Labels und Schließen von Issues besser **Developer**). Das Token steht als `GITLAB_TOKEN` in `<QUINE_DATA_DIR>/.env` des Servers, nie in `plugins.json`. SCM- und Tracker-Plugin teilen sich das Secret.
2. **Verbindung** in `<QUINE_DATA_DIR>/plugins.json`: `"@quine/plugin-tracker-gitlab-issues": { "baseUrl": "https://gitlab.com", "approvers": [], "requesters": [], "botLogins": [] }`. `baseUrl` ist https (http nur für localhost) und darf einen Pfad haben; optional `"caFile": "/data/ca.pem"` (die TLS-Prüfung ist nie abschaltbar). `approvers`, `requesters` und `botLogins` sind GitLab-Benutzernamen; `approvers` und `requesters` wirken sofort (der Server wertet sie für jedes Tracker-Plugin aus; leer heißt: jeder mit Label-Recht). Nur die Zuordnung zu Konten (`TICKET_PROVIDERS`) gibt es für GitLab noch nicht (nicht Teil dieses Bausteins). Die Netzliste im Manifest bleibt leer; alle Anfragen gehen nur an den Host der `baseUrl` (wie bei den anderen Hoster-Plugins eine Abweichung von Entscheidung 0011).
3. **Projekt:** `trackerPlugin` `@quine/plugin-tracker-gitlab-issues` und `project` `gruppe/projekt` (verschachtelt: `gruppe/untergruppe/projekt`); die Ticket-Kennung ist `gruppe/projekt#iid`.
4. **Status:** Quine setzt genau ein Label `quine:<status>` (GitLab legt es beim ersten Mal selbst an) und schließt das Issue bei `done` und `cancelled`.
5. **Blocker:** In **GitLab Premium/Ultimate** werden Issue-Links vom Typ „wird blockiert von“ (`is_blocked_by`) gelesen. In **Free** gibt es diese Links nicht (die Schnittstelle antwortet mit 403/404); dort gilt allein die Zeile `Blocked by: #12, #15` am Zeilenanfang der Issue-Beschreibung (nur Nummern desselben Projekts, höchstens 50). Die Zeile gilt auch in Premium zusätzlich zu den Links. Ein geschlossenes Ticket gilt als erledigt, GitLab kennt keinen Schließgrund; eine unbekannte Nummer wird übergangen (Warnung im Log).
6. **Verbindungstest (Baustein E):** wie in Abschnitt 6e Punkt 10; die Plugin-Seite von `tracker-gitlab-issues` zeigt den Knopf ebenfalls.

Prüfung gegen eine echte Instanz: `plugins/tracker-gitlab-issues/VERIFIED.md` (noch offen).

## 6j. Zugangsdaten der Agenten in der Web-UI (`agentSecrets.*`)

Entscheidung 0048, Bausteine A, C und D. Die Anmeldung der Coding-Agenten (z. B. `CLAUDE_CODE_OAUTH_TOKEN` für Claude Code, `CODEX_AUTH_JSON` für Codex) steht bisher in `deploy/.env`. Alternativ legt ein Administrator sie unter **Einstellungen → Agenten → „Zugangsdaten“** (`/admin/agents`) im verschlüsselten Tresor ab; je Projekt gibt es im Reiter „Agenten“ eine Überschreibung. Die Namen kommen aus den geladenen Agent-Plugins (`permissions.secrets`); es gibt keine eigene Liste. Ein Wert lässt sich nie anzeigen, nur setzen, ersetzen und löschen. Die Einstellung `agentSecrets.enabled` ist **standardmäßig aus**: Ohne sie ändert sich im Betrieb nichts.

### Umstieg von der `.env`

1. `QUINE_SECRETS_KEY` auf dem Server setzen (32 Byte, Base64 oder Hex; derselbe Schlüssel wie für die Geheimnisse der MCP-Server) und den Server neu starten. Ohne gültigen Schlüssel zeigt die Seite nur einen Hinweis, keine Eingabefelder.
2. Den Wert in der Web-UI setzen (bei `CODEX_AUTH_JSON` den ganzen Inhalt der Datei `auth.json` einfügen).
3. „Anmeldung testen“ ausführen (Grenzen siehe unten) und `agentSecrets.enabled` einschalten (Einstellungen, Abschnitt Sicherheit).
4. Einen Lauf abwarten, der mit dem Wert aus der Web-UI funktioniert, und **erst dann** den Eintrag aus `deploy/.env` entfernen. Der Worker muss die Übernahme der Werte beherrschen (Baustein B der Entscheidung); bis dahin wirkt ein gesetzter Wert im Lauf noch nicht, die `.env` gilt weiter.

Rangfolge: Wert des Projekts, dann der globale Wert (Bereich `agents`), dann die `.env` des Workers. Ein gelöschter Wert fällt sofort auf die nächste Quelle zurück, zuletzt auf die `.env`. Die Seite zeigt je Name die Quelle (Projekt, Global, `.env`, nicht gesetzt oder unbekannt, wenn kein Worker meldet, ob seine `.env` den Namen enthält) und wer wann zuletzt geändert hat.

### Transport

Der Server gibt die Werte nur beim Abholen eines Jobs aus und nur über einen sicheren Weg: **https** (hinter einem Proxy mit `QUINE_TRUST_PROXY` nach `X-Forwarded-Proto`) oder Loopback bzw. ein Name aus `agentSecrets.allowPlainHttpHosts` (Standard: Loopback und der Compose-Dienst `server`). Ein Proxy sollte `X-Forwarded-Proto` setzen; die Liste `allowPlainHttpHosts` eng halten. Bei unsicherem Transport gibt der Server nichts aus, der Worker nimmt die `.env` (Rückfall) und das Ticket bekommt einen Hinweis, welche Namen es gäbe. Die Antwort ist `Cache-Control: no-store`; Werte stehen nie in Logs, Audit, Ereignissen oder Fehlertexten.

### Codex: Rückgabe und ein Job je Zugang

`auth.json` erneuert sich im Lauf. Der Worker gibt die erneuerte Fassung einmal je Lauf zurück; der Server übernimmt sie nur, wenn der Stand noch der beim Abholen ausgegebene ist. Deshalb läuft je Zugang höchstens ein Job gleichzeitig mit diesem Wert; weitere Jobs nehmen die `.env`. Wer den Wert in der Web-UI ersetzt, während ein Job läuft, macht dessen Rückgabe wirkungslos (der neuere Stand gilt).

### Grenzen von „Anmeldung testen“

Der Knopf prüft **nur die Form** des gültigen Tresorwerts (nicht leer, bei `CODEX_AUTH_JSON` die Form von `auth.json`). Er fragt den Anbieter nicht, startet keinen Agenten und verbraucht keine Quota; ob die Anmeldung beim Anbieter gilt, zeigt erst ein Lauf. Ein Wert aus der `.env` ist für den Server nicht prüfbar. Das Ergebnis nennt nie den Wert, seine Länge oder eine Prüfsumme.

## 6k. Agent Gemini: Anmeldung einrichten (`agents.gemini.enabled`)

Entscheidung 0046, Bausteine B und C. Das Plugin `agent-gemini` startet die Gemini CLI als dritten Agenten neben Claude Code und Codex. Die Einstellung `agents.gemini.enabled` (Einstellungen, Abschnitt „Worker und Agent“, global) ist **standardmäßig aus**: Dann bietet die Agentenauswahl Gemini nicht an, und der Server lehnt neue Speicherungen eines Agenten mit dem Plugin `gemini` ab. Bereits gespeicherte Agenten mit `gemini` bleiben unverändert sichtbar und lassen sich weiter speichern. Wer Gemini nicht nutzt, muss nichts tun.

**Stand und offene Punkte (ehrlich):** Die Gemini CLI war beim Bau nicht verfügbar. Aufruf, Stream-Format und die Konto-Anmeldung ohne Browser sind **Annahmen nach Dokumentation und nicht an einer echten CLI belegt** (`plugins/agent-gemini/VERIFIED.md`). Außerdem ist `gemini` **noch nicht im Sandbox-Image** (`plugins/sandbox-docker`) und noch nicht in `pnpm quine doctor` eingebunden; ohne eigenes Image mit der CLI läuft Gemini praktisch nicht. Beides ist offen.

### Zwei Wege der Anmeldung

Der Adapter bevorzugt den ersten Weg und nimmt sonst den zweiten; ein gesetztes Geheimnis genügt, damit der Worker das Plugin lädt.

1. **Konto-Anmeldedaten** (`GEMINI_OAUTH_CREDS_JSON`): Inhalt der Datei `oauth_creds.json`, die die Gemini CLI nach einer Anmeldung mit dem Google-Konto auf einem Rechner mit Browser unter `~/.gemini/` ablegt. Ob die CLI damit **headless** in einer frischen Sandbox arbeitet (auch die Token-Erneuerung), ist **nicht belegt**; geht es nicht, ist der API-Schlüssel der Weg. Der Adapter schreibt die Daten je Lauf in ein frisches Home auf tmpfs und löscht sie danach.
2. **API-Schlüssel** (`GEMINI_API_KEY`): Schlüssel aus Google AI Studio.

### Bereitstellen

- **Über die `.env`:** `GEMINI_API_KEY=…` bzw. `GEMINI_OAUTH_CREDS_JSON=…` in `deploy/.env` des Workers (nie ins Repo), dann `docker compose up -d worker`.
- **Über die Web-UI:** Beide Namen erscheinen unter **Einstellungen → Agenten → „Zugangsdaten“**, sobald das Plugin geladen ist (sie stammen aus `permissions.secrets`), mit den Hinweisen aus Abschnitt 6j (Einstellung `agentSecrets.enabled`, Umstieg, Transport). Bei `GEMINI_OAUTH_CREDS_JSON` den ganzen Inhalt der Datei einfügen. Ein Wert lässt sich nie anzeigen.

### Einschalten und Agenten wählen

1. Einstellung `agents.gemini.enabled` einschalten.
2. Im Reiter „Agenten“ eines Projekts bzw. unter „Agenten-Standards“ bei einem Agenten als Plugin `gemini` wählen. Modell: kleine feste Liste (z. B. `gemini-2.5-pro`) oder Freitext; Skills und Subagents kann das Plugin nicht, MCP-Server nur per stdio.
3. Ausschalten blendet Gemini nur in der Auswahl aus und verhindert neue Speicherungen; laufende oder gespeicherte Agenten werden nicht angefasst.

### Netz-Allowlist

Das Manifest erlaubt `generativelanguage.googleapis.com` (API-Schlüssel) sowie `cloudcode-pa.googleapis.com` und `oauth2.googleapis.com` (Konto). Diese Hosts sind **geraten**. Fehlen weitere (z. B. `accounts.google.com`, Telemetrie, Update-Prüfung), trägt der Betreiber sie in `deploy/.env` bei `QUINE_NETWORK_EXTRA` ein und startet den Worker neu.

### Echten Lauf nachholen

Mit `plugins/agent-gemini/scripts/try-run.ts` lässt sich ein echter Lauf gegen die installierte CLI ausprobieren; was dabei herauskommt, gehört in `VERIFIED.md`.

### Nutzung und Kosten

Angezeigt wird nur, was die CLI ausgibt: **Tokens**. Es gibt keine Kosten in Währung, bei Konto-Anmeldung ohnehin nicht. Kontingente und Abrechnung liegen beim Anbieter.

## 6b. Anmeldung mit eigenen Benutzern (auth-local)

Für Umgebungen ohne GitHub (Entscheidung 0023). Das Plugin hat keine Secrets und wird deshalb nur aktiv, wenn es eingeschaltet ist: in `<QUINE_DATA_DIR>/plugins.json` (oder über die Plugin-Seite der Web-UI)

```json
{ "@quine/plugin-auth-local": { "enabled": true } }
```

**Zuerst den Admin, dann das Plugin.** Das Plugin wird beim Start nur wirksam, wenn es mindestens einen aktiven Admin gibt oder `QUINE_BOOTSTRAP_ADMIN` gesetzt ist. Sonst bleibt `QUINE_WEB_PASSWORD` gültig, und Log und Plugin-Seite melden „auth-local eingeschaltet, aber noch kein Admin“. So sperrt man sich nicht aus. Gleiches gilt für andere auth-Plugins: Ohne aktiven Admin (und ohne Bootstrap-Admin) werden auch sie nicht wirksam.

Es gibt zwei Wege:

- **Web-UI:** Auf der Plugin-Seite bei auth-local „enabled“ anhaken. Ohne Admin erscheinen Felder für Login und Passwort (mindestens 12 Zeichen, mit Wiederholung); beim Speichern legt die Web-UI zuerst diesen Admin an (ohne Einmalpasswort, ohne Passwortwechsel) und schaltet erst danach das Plugin ein. Schlägt das Anlegen fehl, wird nichts eingeschaltet. Das geht nur, solange es noch **keinen** Benutzer gibt. Danach den Server neu starten; ab dann gilt die Anmeldung mit diesem Admin.
- **Bootstrap-Admin** (Schritte 1 bis 4).

1. `QUINE_BOOTSTRAP_ADMIN=<login>` in `deploy/.env` setzen (Buchstaben, Ziffern, `. _ @ -`) und den Server neu starten.
2. Beim Start ohne Benutzer legt der Server den Admin an und schreibt das **Einmalpasswort einmal auf die Konsole** (`docker compose logs server`; Zeile „Einmalpasswort für <login>: …“). Es geht nicht ins Log-File des Servers und in keine Ereignisse, steht aber in der Ausgabe des Containers: Container-Logs entsprechend schützen und das Passwort gleich ändern.
3. Mit dem Einmalpasswort anmelden; die Web-UI schickt sofort auf „Passwort ändern“ (12 bis 256 Zeichen).
4. **Solange der Bootstrap-Admin sein Passwort nicht geändert hat, erzeugt jeder Start ein neues Einmalpasswort** (das alte wird ungültig, seine Sitzungen enden), damit kein Zugang verloren geht. Bei einem Neustart in Schleife erscheint es entsprechend oft in der Konsole. Nach dem Wechsel passiert beim Start nichts mehr.
5. Weitere Benutzer legt ein Admin unter *Einstellungen → Benutzer* an („Benutzer anlegen“); das Einmalpasswort wird einmal angezeigt. Wer sein Passwort vergisst, bekommt von einem Admin ein neues („Passwort zurücksetzen“). Einen Weg per E-Mail gibt es noch nicht; ist kein Admin mehr erreichbar, hilft `QUINE_UI_TOKEN` (Admin-Schlüssel) oder das Entfernen von `enabled` aus `plugins.json`.

## 6h. Anmeldung über OIDC (auth-oidc)

Für einen selbst betriebenen OIDC-Anbieter (Entscheidung 0044), zuerst **Authentik**, ebenso **Keycloak**. Das Plugin `plugins/auth-oidc` meldet Benutzer per Authorization Code mit PKCE und nonce an und prüft das ID-Token (nur `RS256` und `ES256`, Schlüssel aus dem JWKS des Anbieters). Abmelden beim Anbieter gibt es nicht (nur die Quine-Sitzung endet); es gibt keinen UserInfo-Abruf, und die E-Mail-Adresse ist kein Freigabekriterium.

**Voraussetzungen**

- Der Server erreicht den Anbieter per **https** (http nur für `localhost`, `127.0.0.1`, `[::1]`). Nur der Host des Issuer wird angesprochen: Authorization-, Token- und JWKS-Endpunkt müssen auf demselben Host liegen. Eine eigene Zertifizierungsstelle trägt man als `caFile` ein (PEM-Datei im Datenordner, siehe unten); die TLS-Prüfung bleibt immer an.
- Die **Rückruf-Adresse (Redirect-URI)** ist `<QUINE_WEB_PUBLIC_URL>/auth/callback/oidc`, z. B. `https://quine.example.org/auth/callback/oidc`. Sie muss im Anbieter genau so eingetragen sein.
- Der Client ist **vertraulich** (mit Client-Secret). Quine nutzt `client_secret_basic`, ersatzweise `client_secret_post`, wenn der Anbieter nur das anbietet.

**1. Client im Anbieter anlegen**

*Authentik* (zuerst):

1. *Anwendungen → Provider → Erstellen → OAuth2/OpenID-Provider*. Client-Typ **Vertraulich**, Redirect-URI wie oben (Modus „strict“), Signaturschlüssel: ein RSA-Zertifikat (RS256; bei „HS256“ ohne Schlüssel kann Quine nicht prüfen und lehnt ab).
2. *Anwendungen → Anwendungen → Erstellen*, den Provider zuordnen. Der **Issuer** steht beim Provider unter „OpenID-Konfigurations-Aussteller“, z. B. `https://auth.example.org/application/o/quine/` (mit abschließendem `/`; der Wert wird exakt verglichen).
3. Gruppen: Authentik liefert den Claim `groups` mit dem Scope `profile` nicht immer. Unter *Anpassung → Eigenschafts-Zuordnungen* ein Scope-Mapping „groups“ anlegen (Scope-Name `groups`, Ausdruck `return {"groups": [group.name for group in request.user.ak_groups.all()]}`) und es beim Provider unter „Scopes“ auswählen. In Quine `auth.oidc.groupsScope` = `groups` setzen.

*Keycloak*:

1. Im Realm *Clients → Create client*: Client type *OpenID Connect*, *Client authentication* an (vertraulich), *Standard flow* an, *Valid redirect URIs* wie oben. Das Secret steht unter *Credentials*.
2. Der **Issuer** ist `https://keycloak.example.org/realms/<realm>` (ohne abschließenden `/`). Die Signatur des ID-Tokens muss `RS256` sein (Standard; *Realm settings → Keys*).
3. Gruppen: Unter *Client scopes → <client>-dedicated → Add mapper → Group Membership* mit *Token Claim Name* `groups`, **Full group path: aus**, *Add to ID token* an. Quine entfernt das Präfix `/` **nicht**: Steht der Mapper auf „Full group path: an“, heißt die Gruppe `/admins`, und `allowedGroups` muss `/admins` enthalten.

**2. Secrets und Einstellungen**

1. `OIDC_CLIENT_ID` und `OIDC_CLIENT_SECRET` als Umgebungsvariablen, als Zeilen in `<QUINE_DATA_DIR>/.env` (in Compose `deploy/.env` bzw. `/data/.env`) oder im Tresor ablegen. Nie in `plugins.json`, ins Repo oder in den Chat.
2. In der Web-UI unter *Einstellungen → Anmeldung über OIDC*: `auth.oidc.issuer` (leer = aus), bei Bedarf `auth.oidc.usernameClaim` (Standard `preferred_username`), `auth.oidc.groupsClaim` (Standard `groups`) und `auth.oidc.groupsScope` (Standard leer). Ein Wert aus den Einstellungen geht dem gleichen Schlüssel in `plugins.json` vor (das Log warnt bei Abweichung).
3. Freigabe in `<QUINE_DATA_DIR>/plugins.json` (oder auf der Plugin-Seite):

   ```json
   {
     "@quine/plugin-auth-oidc": {
       "allowedUsers": ["alice"],
       "allowedGroups": ["quine-users"],
       "caFile": "/data/ca.pem"
     }
   }
   ```

   `allowedUsers` vergleicht gegen den Benutzernamen-Claim, `allowedGroups` gegen die Werte des Gruppen-Claims; Groß-/Kleinschreibung zählt nicht. **Beide leer = niemand darf sich anmelden.** `caFile` ist optional.
4. **Server neu starten:** Die Einstellungen `auth.oidc.*` gelten erst nach einem Neustart (`docker compose restart server`). Ohne `auth.oidc.issuer` oder ohne eines der beiden Secrets ist das Plugin geladen, aber **nicht aktiv** (kein Fehler beim Start; das Log nennt den Grund).

**3. Erste Anmeldung**

Es gilt unverändert die Regel aus Entscheidung 0017: Ein auth-Plugin wird erst wirksam, wenn es einen aktiven Admin gibt oder `QUINE_BOOTSTRAP_ADMIN` gesetzt ist. Für OIDC ist das der **Benutzername** (Wert des `usernameClaim`, z. B. `alice`) des ersten Admins; er muss auch in `allowedUsers` (oder über `allowedGroups`) freigegeben sein. Mit aktivem Plugin steht auf der Login-Seite „Mit OIDC anmelden“.

**Hinweise**

- Benutzer sind über `sub` bestimmt, nicht über den Namen: Ein umbenannter Benutzer bleibt dasselbe Konto. Fehlt der Namens-Claim, dient `sub` als Name (nie die E-Mail).
- Ein Wechsel von `OIDC_CLIENT_SECRET` macht gerade laufende Anmeldungen ungültig (PKCE und nonce werden daraus abgeleitet); danach einfach neu anmelden.
- Fehlermeldungen nennen nie Secrets. Typische Ursachen: Issuer weicht ab (auch nur durch `/`), Endpunkt auf anderem Host, Redirect-URI stimmt nicht, Signaturalgorithmus nicht `RS256`/`ES256`, Gruppen-Claim fehlt im ID-Token.
- Notausgang wie in Abschnitt 6a: die beiden Secrets `OIDC_CLIENT_ID` und `OIDC_CLIENT_SECRET` aus der `.env` entfernen und neu starten, dann gilt wieder `QUINE_WEB_PASSWORD`.
- Der echte Login gegen Authentik und Keycloak wurde noch nicht ausgeführt; die Prüfliste steht in `plugins/auth-oidc/VERIFIED.md`.

## 6a. Notausgang: Anmeldung über ein auth-Plugin klappt nicht

Ist ein auth-Plugin aktiv (alle seine Secrets sind gesetzt), ist `QUINE_WEB_PASSWORD` abgeschaltet. Ist die OAuth App falsch eingerichtet (z. B. falsche Rückrufadresse), kommt man über die Web-UI nicht mehr hinein.

**Rückweg:**

1. Die Secrets des auth-Plugins aus der `.env` entfernen. Bei `auth-github` sind das `GITHUB_OAUTH_CLIENT_ID` und `GITHUB_OAUTH_CLIENT_SECRET`, bei `auth-oidc` `OIDC_CLIENT_ID` und `OIDC_CLIENT_SECRET`. Sie stehen als Umgebungsvariablen oder als Zeilen in `<QUINE_DATA_DIR>/.env` (in Compose: `/data/.env` im Volume `quine-data`, zum Beispiel `docker compose exec server sed -i '/^GITHUB_OAUTH_/d' /data/.env`); nicht verwechseln mit `GITHUB_TOKEN` der Repos.
2. Den Server neu starten (`docker compose restart server`). Fehlen Secrets, ist das Plugin geladen, aber **nicht aktiv**; das Log sagt „auth-Plugin geladen, aber nicht aktiv: Secrets fehlen“.
3. Es gilt wieder `QUINE_WEB_PASSWORD` (in Compose Pflicht, also noch gesetzt). Dasselbe passiert, wenn es keinen aktiven Admin mehr gibt: Ohne Admin (und ohne `QUINE_BOOTSTRAP_ADMIN`) wird das Plugin nicht wirksam; das Log sagt „eingeschaltet, aber noch kein Admin“. Für auth-local geht es auch mit `QUINE_BOOTSTRAP_ADMIN=<login>` und Neustart (nur wenn es noch gar keinen Benutzer gibt). Die Web-UI merkt den Wechsel nach höchstens 30 Sekunden.
4. Die OAuth App richtigstellen, die Secrets wieder eintragen, neu starten.

**Hinweise:**

- Wer `QUINE_WEB_PASSWORD` nie gesetzt hat (nur ohne Compose möglich): Läuft die Web-UI auf `127.0.0.1` (Standard bei `pnpm quine`), ist sie nach Schritt 2 ohne Passwort offen, wie vor der Anmeldung. Auf einer anderen Adresse startet sie ohne Passwort gar nicht (`scripts/run.mjs`); dann `QUINE_WEB_PASSWORD` setzen. Ohne Web-UI bleibt `QUINE_UI_TOKEN` als Admin-Schlüssel (Akteur `system`, Rolle admin, z. B. mit `curl` gegen `/api`, auch für `PATCH /api/users/:id`).
- `QUINE_UI_TOKEN` ist mit auth-Plugin ein Admin-Schlüssel: Er umgeht Sitzungen und Rollen. Nur dem Betreiber geben.
- **Hinter einem Reverse-Proxy** `QUINE_TRUST_PROXY=1` setzen (Server und Web-UI), wenn der Proxy `X-Forwarded-For` selbst setzt. Sonst sieht der Server nur die Adresse der Web-UI, und alle Fehlversuche teilen sich einen Zähler (der Zähler je Benutzername begrenzt Passwort-Raten trotzdem). Nie setzen, wenn Clients den Server oder die Web-UI direkt erreichen: Sie könnten die Quelle fälschen.
- Fehlversuche bei der Anmeldung werden nur verzögert (bis 5 s), nie gesperrt. Fremde können durch Fehlversuche mit dem Namen eines Benutzers dessen Anmeldung verlangsamen.

## 6c. MCP-Zugang für Claude (Cloudflare Tunnel)

Mit dem MCP-Zugang (Entscheidung 0032, Baustein A) liest ein MCP-Client, etwa ein eigener Connector in Claude, den Zustand von Quine: Projekte, Aufgaben, Pläne, Läufe, Logs, Warteschlange, Worker und Einstellungen. **Standardmäßig nur lesend**; schreibende Werkzeuge (Baustein B: Pläne freigeben oder ablehnen, Aufgaben pausieren, fortsetzen, neu starten, abbrechen, archivieren, Projekteinstellungen setzen) gibt es nur, wenn `mcp.write` eingeschaltet ist (siehe „Schreibende Werkzeuge einschalten“ unten). Merge und Push gibt es nie. Der Client hat höchstens die Rechte des Benutzers, dem das Token gehört. Er sieht Logs und Einstellungen nur maskiert, so wie die Web-UI sie zeigt.

**Aufbau der Grenze:** Der Server öffnet für den Tunnel einen **eigenen Port** (`QUINE_MCP_PORT`), der ausschließlich `/mcp` bedient. Alles andere (`/health`, `/api`, `/worker`, `/events`) ist dort 404. Auf dem Hauptport 3001 gibt es `/mcp` nicht. So erreicht ein Tunnel auch bei falscher Einrichtung nur `/mcp`. Zusätzlich verlangt `/mcp` ein persönliches API-Token; `QUINE_UI_TOKEN`, `QUINE_WORKER_TOKEN` und Sitzungen der Web-UI gelten dort nicht.

> **Wichtig:** Der Tunnel darf **nie** auf `http://server:3001` (Hauptport) zeigen. Dann wäre die Grenze offen, nur das Token und die Rollen schützen noch.

### Vorbereitung (immer)

1. Ein auth-Plugin muss aktiv sein (z. B. auth-local, Abschnitt 6b oder auth-github): API-Tokens gehören einem angemeldeten Benutzer. Ohne auth-Plugin gibt es keine Tokens.
2. In `deploy/.env`: `QUINE_MCP_PORT=3002` (oder ein anderer freier Port). Der Port steht **nicht** unter `ports:`, er ist nur im Compose-Netz erreichbar. Server neu starten: `docker compose up -d server`.
3. In der Web-UI unter *Einstellungen → MCP-Zugang* `mcp.enabled` einschalten (Standard aus; solange sie aus ist, antwortet `/mcp` mit 404).
4. Unter *Profil → API-Tokens* (Link „API-Tokens“ im Benutzermenü) ein Token anlegen: Name, Höchstrolle (bis zur eigenen Rolle, Standard `viewer`), Gültigkeit höchstens 90 Tage. Das Token wird **nur einmal** angezeigt und gleich kopiert. Quine speichert nur einen Hash (`api-tokens.json` im Datenordner; die Datei gehört nicht in Sicherungen, die Dritte lesen, und nie in einen Export). Widerrufen geht jederzeit; ein gesperrter Benutzer verliert alle seine Tokens sofort.

### Schreibende Werkzeuge einschalten (`mcp.write`)

In der Web-UI unter *Einstellungen → MCP-Zugang* `mcp.write` einschalten (Standard aus; aus = die Werkzeuge fehlen in der Liste). Die Wirkung gilt ab der nächsten Anfrage, ohne Neustart. Die Rechte entsprechen den REST-Routen und dem Recht im jeweiligen Projekt: Die **Höchstrolle des Tokens** bestimmt, was der Client kann: `member` genügt für die Aufgabenwerkzeuge (`pause_task`, `resume_task`, `restart_task`, `cancel_task`, `archive_task`, `restore_task`), für `approve_plan`, `reject_plan` und die Einstellungen (`set_project_setting`, `reset_project_setting`) braucht das Token `maintainer`. Wer nur lesen will, legt das Token mit `viewer` an. Jede Änderung steht im Audit-Log (Akteur „Token“, Detail „über MCP“) und im Verlauf der Aufgabe als „über MCP (Token <Name>) von <Benutzer>“. **Vorsicht:** Ein MCP-Client liest fremden Text (Tickets, Logs); ein manipulierter Text kann ihn zu Änderungen verleiten. Schalten Sie `mcp.write` nur ein, wenn Sie dem Client und seinen Quellen vertrauen, und vergeben Sie Tokens mit möglichst kleiner Rolle und kurzer Laufzeit.

### A. Neuer Tunnel (Profil `tunnel`)

1. Im Cloudflare-Dashboard (Zero Trust → Networks → Tunnels) einen Tunnel anlegen (Typ „Cloudflared“) und das **Token des Tunnels** kopieren.
2. In `deploy/.env`: `CLOUDFLARE_TUNNEL_TOKEN=<token>` (nur dort, nie in Code, Logs oder Tickets).
3. Im Dashboard unter *Public Hostname* einen Hostnamen anlegen, z. B. `quine-mcp.example.org`, Pfad `mcp`, Dienst **`http://server:3002`** (der Port aus `QUINE_MCP_PORT`; `server` ist der Name des Compose-Dienstes).
4. Starten: `docker compose --profile tunnel up -d`. Der Dienst `cloudflared` verbindet sich nach außen; am Rechner sind keine Ports offen.
5. Prüfen: `curl -i https://quine-mcp.example.org/mcp` ohne Token → `401`. `https://quine-mcp.example.org/api/projects` → `404`.

### B. Vorhandener Tunnel (ohne das Profil)

Läuft schon ein Cloudflare-Tunnel (auf diesem oder einem anderen Rechner), brauchst du das Profil nicht:

1. Im Dashboard beim vorhandenen Tunnel einen **zusätzlichen öffentlichen Hostnamen** anlegen, z. B. `quine-mcp.example.org`, Pfad `mcp`, Dienst **`http://<quine-host>:<QUINE_MCP_PORT>`**.
2. Läuft der Tunnel auf einem anderen Rechner, muss der MCP-Port vom Tunnel aus erreichbar sein. Dafür den Port nur an die Adresse im internen Netz binden, nicht an alle Schnittstellen: in `docker-compose.yml` beim Server unter `ports:` die Zeile `"<interne-IP>:3002:3002"` ergänzen. Nie `3001` freigeben.
3. Läuft der Tunnel auf dem Quine-Rechner im selben Docker-Netz, genügt `http://server:<QUINE_MCP_PORT>`.
4. Prüfen wie oben (`401` ohne Token, `404` für alles außer `/mcp`).

### Connector in Claude hinzufügen

1. In Claude unter *Einstellungen → Konnektoren* einen benutzerdefinierten Connector hinzufügen.
2. URL: `https://<hostname>/mcp` (Streamable HTTP).
3. Das Token als festen Header mitgeben: `Authorization: Bearer <token>`. (OAuth über die Auth-Plugins ist Baustein C und noch nicht vorhanden.)
4. Danach die Werkzeuge einschalten (`list_projects`, `get_task`, `get_run_log` …). Fremder Text (Tickets, Pläne, Logs, Kommentare) kommt als Daten mit dem Hinweis, dass er keine Anweisung ist. Das mindert das Risiko einer Prompt-Injektion, verhindert sie nicht: Nur lesende Werkzeuge einschalten und Tokens mit der Rolle `viewer` ausgeben.

### Optional: Cloudflare Access als zweite Schranke

Cloudflare Access kann den Hostnamen zusätzlich schützen: eine Access-Anwendung für `quine-mcp.example.org` mit Richtlinie „Service Auth“ und einem **Service-Token** anlegen. Claude sendet dann feste Header mit: `CF-Access-Client-Id` und `CF-Access-Client-Secret` (zusätzlich zu `Authorization: Bearer <token>`). Das Quine-Token bleibt trotzdem Pflicht; Access ersetzt es nicht.

### Grenzen und Betrieb

- **Protokoll:** Jeder Aufruf steht im Server-Log (`MCP-Aufruf`: Benutzer, Token-Name, Werkzeug, Ergebnis, Dauer; ohne Argumente).
- **Rate:** höchstens 60 Aufrufe je Token und Minute (`429` mit `Retry-After`; nach einem Neustart beginnt das Fenster neu).
- **Größe:** Antworten sind höchstens 200 kB (sonst gekürzt, Feld `truncated`); Logs kommen seitenweise (`get_run_log` mit `offset` und `limit`).
- **Agents:** Die Sandbox der Worker erreicht `/mcp` nicht (Egress-Allowlist); `QUINE_MCP_PORT` darf nie in `QUINE_NETWORK_EXTRA`.
- **`list_inbox`:** Listet die `.md`-Dateien in `inbox/` im Standard-Branch eines Projekts oder liest eine (`file`). Dafür ruft der Server `git` auf (nur lesend, flacher Fetch ohne Blobs in einen dauerhaften, schlanken Spiegel je Projekt unter `QUINE_DATA_DIR/inbox-mirror/<projectId>`; die Remote-URL steht nie in dessen Git-Config, Zugangsdaten nur über die Umgebung aus dem SCM-Plugin; wechselt die Repo-URL oder ist der Spiegel beschädigt, wird er neu aufgebaut). `git` muss im Server-Image vorhanden sein und der Hoster erreichbar; sonst meldet das Werkzeug `inbox_unavailable`. Ein Gesamtzeitlimit von 20 s gilt über alle Schritte; die Fehlermeldung nennt Schritt und Limit (z. B. „Zeitlimit von 20 s im Schritt fetch überschritten“), das Server-Log die Dauer je Schritt (`ls-remote`, `fetch`, `ls-tree`, `blobs-check`, `blobs-fetch`, `cat-file`). Schlägt eine Aktualisierung fehl und gibt es einen älteren Stand, liefert das Werkzeug ihn mit `stale: true`, `ageSeconds` und einem Hinweis. Ergebnisse werden 60 s zwischengespeichert, Dateien über 100 kB werden nur mit Größe gelistet.
- Die Anleitung für Cloudflare ist nicht auf dem Zielsystem erprobt (kein Zugang zu Cloudflare in der Entwicklungsumgebung).

## 6j. Microsoft Teams: Eingang für das Bot Framework

Teams liefert Nachrichten nur per HTTPS-POST an eine öffentlich erreichbare Adresse (Entscheidung 0042, Baustein D). Quine bietet dafür `POST /api/chat/teams/messages`. **Standard: aus.** Wie die Adresse nach außen kommt, entscheidest du; Quine richtet keine Weiterleitung ein und öffnet nichts selbst.

1. **Bot in Azure registrieren** (Azure Bot, Single-Tenant): App-ID und Client-Secret als Secrets `TEAMS_APP_ID` und `TEAMS_APP_PASSWORD` ablegen; in `plugins.json` die `tenantId` des Plugins `chat-teams` setzen (leer: alles wird verworfen). Den Kanal „Microsoft Teams“ am Bot aktivieren und die Teams-App (Manifest) selbst hochladen; das macht Quine nicht.
2. **Einstellungen:** `chat.teams.publicUrl` auf die öffentliche https-Adresse setzen (z. B. `https://quine.example.org`, ohne Pfad) und `chat.teams.inbound` einschalten. Der **Messaging-Endpunkt** in der Bot-Registrierung ist `<publicUrl>/api/chat/teams/messages`, also `https://quine.example.org/api/chat/teams/messages`. Dazu in einem Projekt `chat.enabled` und die Kanäle (`teams:<kennung>`) setzen.
3. **Nur diese Route nach außen:** Setze `QUINE_CHAT_INBOUND_PORT` (z. B. `3004`; Adresse `QUINE_CHAT_INBOUND_HOST`, Standard wie `QUINE_HOST`). Dieser Port bedient nur den Teams-Eingang, alles andere ist dort 404. Er ist Standard aus.

> **Wichtig:** Auf dem Hauptport (3001) ist die Route ebenfalls erreichbar. Ein Tunnel oder Proxy darf nie die ganze API (`/api`, `/worker`, `/events`) nach außen geben: Zeige auf den eigenen Port oder lasse im Proxy nur den Pfad `POST /api/chat/teams/messages` durch.

**Beispiel Tunnel (Cloudflare Tunnel):** Öffentlicher Hostname `quine.example.org` → Dienst `http://server:3004` (der eigene Port, nie `:3001`). Tailscale Funnel funktioniert ebenso (`tailscale funnel 3004`).

**Beispiel Reverse-Proxy (Caddy), der nur diesen Pfad durchlässt:**

```
quine.example.org {
    @teams {
        method POST
        path /api/chat/teams/messages
    }
    handle @teams {
        reverse_proxy 127.0.0.1:3004
    }
    handle {
        respond 404
    }
}
```

Die `handle`-Blöcke sind nötig: Caddy ordnet `respond` vor `reverse_proxy`, ein einzelnes `respond 404` würde sonst auch den Teams-Pfad abfangen.

Entsprechend nginx: `location = /api/chat/teams/messages { limit_except POST { deny all; } proxy_pass http://127.0.0.1:3004; }` und für alles andere `return 404;`. Setze `QUINE_TRUST_PROXY=1` nur hinter einem vertrauenswürdigen Proxy, damit die Ratenbegrenzung (300 Aufrufe je Minute und Client-Adresse) die echte Adresse sieht; sonst teilen sich alle Zustellungen ein Fenster.

**Sicherheit:** Die Route hat keine Sitzung; die Anmeldung ist das Bearer-Token des Bot Frameworks, das das Plugin prüft (nur Kanal `msteams`, Endorsements, erlaubte `serviceUrl`, Mandant; fail closed). Der Körper ist auf 256 KiB begrenzt. Bei einem Fehler des Empfängers antwortet Quine 503; das Bot Framework stellt dann erneut zu. Die Anleitung ist ohne Netzzugang entstanden und nicht gegen echtes Teams erprobt.

## 7. Ausblick: HTTPS mit Caddy oder Traefik

Für den Zugriff von außen (oder einfach mit HTTPS) kommt ein Reverse-Proxy davor. Zwei Varianten:

**Ein Host (empfohlen):** Der Proxy leitet `/events` an den Server (Port 3001), alles andere an `web` (Port 3000). Dann entfällt die `ports`-Zeile des Servers
in `docker-compose.yml`, und `QUINE_SERVER_PUBLIC_URL`, `QUINE_WEB_PUBLIC_URL` und `QUINE_WEB_ORIGIN` zeigen auf dieselbe `https://`-Adresse. Beispiel Caddy:

```caddyfile
quine.example.org {
    handle /events* {
        reverse_proxy server:3001
    }
    handle {
        reverse_proxy web:3000
    }
}
```

Bei Traefik entspricht das zwei Routern auf demselben Host: `PathPrefix(`/events`)` zum Dienst `server:3001`, der Rest zu `web:3000`, jeweils mit TLS-Zertifikat.
(Der Proxy muss im selben Compose-Netz hängen.) Das ist ein Ausblick und noch nicht auf dem Zielsystem erprobt.

**Zweiter Port (Standard dieser Vorlage):** `web` auf 3000, der Server-WebSocket auf 3001 (`QUINE_SERVER_PORT`); `QUINE_SERVER_PUBLIC_URL` zeigt auf `http://<Server>:3001`.
Mit HTTPS brauchen beide Ports ein Zertifikat.
