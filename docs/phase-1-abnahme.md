# Abnahme von Phase 1

**Tor Phase 1** (SPEC.md): Eine Chat-Aufgabe in einem Test-Repo führt zu einem Pull Request mit grünen Tests. Hier steht, wie das
belegt wird, und der Bericht des echten Laufs. Den echten Lauf führt der Betreiber aus: Er braucht Docker, das Claude-Abo
und ein GitHub-Test-Repo, also alles, was der Coding-Agent nicht hat.

## Vorbereitung

1. [INSTALL.md](INSTALL.md) durcharbeiten, bis `pnpm quine doctor` nur „ok“ meldet (auch beim Punkt „GitHub-Zugriff“: `pnpm quine doctor --repo besitzer/test-repo`).
2. Ein **Test-Repo** auf GitHub, mit einem ersten Commit und einer kleinen Projektstruktur (z. B. ein Node-Projekt mit
   `package.json` und einem Test-Befehl) **und einer CI**, die bei Pull Requests die Tests ausführt, z. B. `.github/workflows/test.yml`
   mit `actions/checkout`, `actions/setup-node` und `npm test`. Ohne CI kann das Skript „grüne Tests“ nicht belegen und meldet
   „nicht bestanden“. „Automatically delete head branches“ einschalten (für `--merge`).
   Das Token darf nur dieses Repo sehen; für die Abnahme braucht es zusätzlich **„Actions: Read-only“** (zum Lesen der CI-Läufe; das Recht „Checks“ gibt es für fein granulierte Tokens nicht zuverlässig) sowie **„Pull requests: Read and write“** und **„Contents: Read and write“** (ohne `--merge` schließt das Skript den Pull Request und löscht den Branch; fehlen die Rechte, bleibt beides offen und der Bericht enthält eine Warnung).
3. In einem Terminal `pnpm quine` laufen lassen.

## Der Lauf

In einem zweiten Terminal:

```bash
pnpm e2e:phase1 -- --repo besitzer/test-repo --report data/abnahme-1.md
```

Das Skript `scripts/e2e-phase1.ts` arbeitet gegen die laufende Instanz:

1. prüft, dass der Server antwortet und das GitHub-Token in das Repo schreiben darf (eine Vorabprüfung auf den Stand des Test-Repos gibt es nicht; die Abnahme funktioniert auch, wenn dort schon Funktionen aus früheren Läufen liegen),
2. legt ein Projekt für das Repo an (oder nimmt das vorhandene; Autopilot wird auf Halbautomatisch gestellt, damit der Plan freigegeben werden kann),
3. sendet eine Aufgabe mit **eindeutigem Namen je Lauf**: **„Füge in src/abnahme/ die Funktion abnahme_<datum>_<zufall>(a, b) mit Test hinzu“** (Datum UTC `YYYYMMDD`, Zufall 6 Hex-Zeichen, z. B. `abnahme_20261207_a1b2c3`),
4. wartet auf den Plan (bis 20 Minuten) und gibt ihn frei,
5. wartet auf den Pull Request (bis 45 Minuten, `--timeout-min` ändert das),
6. prüft über die GitHub-API, dass der Pull Request diese Funktion und einen Test dafür enthält (gesucht wird der Name, der Pfad `src/abnahme/` wird nicht streng geprüft),
7. wartet auf die Prüfungen (CI) des Pull Requests (bis 15 Minuten) und verlangt, dass alle grün sind,
8. ohne `--merge`: schließt den Pull Request ohne Merge und löscht seinen Branch (nur wenn der Branch im Test-Repo liegt und nicht der Standard-Branch ist; ist er schon weg, gilt das als erledigt). Fehler dabei lassen die Abnahme bestehen und erscheinen als Warnung, weil der Nachweis schon erbracht ist,
9. gibt einen Bericht aus (und schreibt ihn mit `--report` in eine Datei).

Der Server fragt offene Pull Requests jede Minute ab und setzt die Aufgabe bei einem ohne Merge geschlossenen Pull Request auf `cancelled` (Ereignis `pr-closed`); das Skript wartet darauf nicht.

Mit **`--merge`** geht es statt des Schließens weiter: Das Skript mergt den Pull Request und prüft, dass die Aufgabe `done` wird (der Server fragt jede Minute
nach, das Skript wartet bis zu fünf Minuten). Den Branch löscht GitHub („Automatically delete head branches“). Bei jedem Lauf mit `--merge` bleibt eine eindeutig benannte Datei in `src/abnahme/` im Test-Repo zurück; Aufräumen dort ist Sache des Betreibers.

```bash
pnpm e2e:phase1 -- --repo besitzer/test-repo --merge --report data/abnahme-1.md
```

Hinweis: Ohne `--merge` ist der Pull Request nach dem Lauf schon geschlossen (er bleibt auf GitHub les- und ansehbar: Diff, Titel, Text, Commit „Quine“, aber der Branch ist gelöscht). Wer den Pull Request vor dem Merge in Ruhe ansehen will, startet gleich mit `--merge` und prüft ihn danach.

Exitcodes: 0 bestanden, 1 nicht bestanden (die Meldung nennt den Schritt), 2 Voraussetzung fehlt.

Zusätzlich vom Betreiber auszuführen und festzuhalten (gehört zum echten Lauf):

- `pnpm --filter @quine/worker try-pr -- --repo besitzer/test-repo --cleanup` (Ergebnis in `plugins/scm-github/VERIFIED.md`),
- Strg+C bei laufendem Lauf: Es bleiben keine Container und Netze (`docker ps -a --filter name=quine-sbx`, `docker network ls --filter name=quine-sbx`),
- Neustart von `pnpm quine` mit offenem Lauf: Der Worker räumt auf und die Aufgabe läuft weiter oder wird neu eingeplant.

## Bericht

**Phase 1 ist abgenommen** (2026-12-06, Lauf 3 unten).

### Was ohne den echten Lauf belegt ist

- Die Ablauflogik des Skripts ist gegen einen gespielten Server und ein gespieltes GitHub getestet (`apps/cli/test/acceptance.test.ts`): Erfolg ohne und mit Merge,
  vorhandenes Projekt, eindeutiger Name je Lauf, Lauf trotz vorhandener Funktionen im Test-Repo, Schließen und Branch-Löschen ohne Merge (und Aufräumfehler als Warnung), kein Test im Pull Request, Merge nicht möglich, fehlgeschlagene Aufgabe, Zeitüberschreitung, Token nie in der Ausgabe.
- Die Prüfung „enthält die Funktion und einen Test“ erkennt TypeScript/JavaScript, Python, Go, Rust und Java anhand der eingefügten Zeilen
  (Funktion `add`, Testdatei oder Test in derselben Datei, der `add` aufruft).
- Jeder Baustein davor ist einzeln belegt: Server (API-Tests), Worker (Ende-zu-Ende mit Fake-Agent und echtem lokalem Git-Remote),
  Agent (echter Lauf in `plugins/agent-claude-code/VERIFIED.md`), Sandbox (echtes Docker, `plugins/sandbox-docker/VERIFIED.md`), Web-UI (Smoke-Test in der CI).
- **Nicht belegt:** das Zusammenspiel aller Teile mit dem echten Agenten, echtem GitHub und echtem Docker an einem Stück. Genau das zeigt dieser Lauf.

### Lauf des Betreibers

Umgebung aller Läufe: Windows 11, Docker Desktop, Node 24, Claude Code 2.1.330 mit Abo-Token (`claude setup-token`), privates Test-Repo `tezmanian/quine-test` (Node-Projekt mit CI über GitHub Actions), fein granuliertes GitHub-Token.

### Lauf 3 (2026-12-06T20:41:57Z): bestanden, mit Merge

- Aufgabe `01a24d17-8c0c-7e1c-90c3-a746400c38e0`, Pull Request https://github.com/tezmanian/quine-test/pull/5
- Dateien im Pull Request: `src/add.js`, `test/add.test.js`

| Schritt | Ergebnis | Dauer |
| --- | --- | --- |
| Server erreichbar | ok | 25 ms |
| Zugriff auf das Test-Repo | ok | 400 ms |
| Test-Repo enthält noch keine Funktion add | ok | 624 ms |
| Projekt anlegen oder wiederverwenden | ok | 2 ms |
| Aufgabe senden | ok | 9 ms |
| Plan abwarten | ok | 15 s |
| Plan freigeben | ok | 11 ms |
| Pull Request abwarten | ok | 15 s |
| Pull Request enthält Funktion und Test | ok | 452 ms |
| Tests im Pull Request grün (CI des Test-Repos) | ok | 12 s |
| Pull Request mergen | ok | 3 s |
| Aufgabe wird done (Abfrage des Servers) | ok | 60 s |

### Frühere Läufe und was sie gefunden haben

- **Lauf 1** (20:19Z): PR #3 mit Funktion, vier Testfällen und grüner CI; nicht bestanden nur im letzten Schritt: Fein granulierte Tokens dürfen Check-Runs nicht lesen (HTTP 403). Behoben: Die Abnahme liest bei 403 die Läufe von GitHub Actions (Recht „Actions: Read-only“).
- **Lauf 2** (20:34Z): nicht bestanden mit „Der Build hat keine Dateien geändert“. Richtiges Verhalten: PR #3 war inzwischen gemergt, `add` gab es schon. Zunächst behoben durch eine Vorabprüfung und Zurücksetzen des Test-Repos (quine-test #4); inzwischen ersetzt: Die Abnahme erzeugt je Lauf eine Aufgabe mit eindeutigem Funktionsnamen und braucht keinen bestimmten Stand des Test-Repos mehr (keine Vorabprüfung). Läufe 1 bis 3 benutzten noch die feste Aufgabe `add(a, b)`.
- Beim Start unter Windows: Absturz von Node nach getaner Arbeit (`UV_HANDLE_CLOSING`, `process.exit()` mit offenen Handles) und übrig gebliebene Prozesse eines früheren Starts (Port belegt). Behoben: Beenden ohne `process.exit()` mit offenen Handles, Portprüfung vor dem Start, PID-Datei und `pnpm quine stop`.

### Zusatzprüfungen

- `try-pr` gegen das private Test-Repo: bestanden (siehe `plugins/scm-github/VERIFIED.md`).
- Strg+C und Neustart von `pnpm quine` unter Windows: Übrig gebliebene Prozesse waren der Anlass für `pnpm quine stop` und die Portprüfung; der Ablauf mit beiden ist im täglichen Betrieb weiter zu beobachten.
