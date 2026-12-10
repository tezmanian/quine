# Test-Suite in der Sandbox (Abweichungen zur CI)

Werkzeug: `scripts/sandbox-suite.sh` (Anleitung in `docs/betrieb.md`, „Test-Suite in der Sandbox“).

## Stand: noch kein echter Lauf (offener Punkt für den Betreiber)

Die Entwicklungsumgebung, in der dieser PR entstand, hat **kein Docker**. Das Skript, die Diagnose und der Plan sind deshalb nur
auf Syntax (`bash -n`) und gegen den Provider-Ablauf (Test `suite-plan.test.ts`, vergleicht mit den Aufrufen von `create`) geprüft,
**nicht** gegen einen echten Container. Die Liste unten stammt aus **Code-Analyse der Tests**; jede Zeile ist eine Vermutung, bis der
Betreiber `scripts/sandbox-suite.sh` einmal gelaufen ist und die Spalte „Beleg“ ausgefüllt hat (Log: `data/sandbox-suite/<id>.log`).
Der Abschnitt „Rote Tests“ der Zusammenfassung (`<id>.summary.md`) bitte hier unten anfügen.

Grundlage der Vermutungen: Docker legt `--tmpfs` ohne `exec` als **noexec** an (`/tmp` und `/home/agent` in `sandboxRunArgs`); der Arbeitsordner (Bind-Mount) und `node_modules` sind ausführbar.

## Liste

| # | Verdacht | Betroffen | Ursache | Gruppe | Beleg |
|---|---|---|---|---|---|
| 1 | `/tmp` noexec | `apps/worker/test/push.test.ts`, `patch.test.ts` (Tests mit Git-Hooks) | Hook-Skripte in `os.tmpdir()` laufen nicht (Docker legt `--tmpfs` ohne `exec` als noexec an) | **(a) erledigt durch #185**: `testBase()` in `apps/worker/test/stack.ts` prüft per Probe, ob `os.tmpdir()` ausführbar ist, Test `tmp-exec.test.ts`. Dieser PR ändert dort nichts. | erledigt (#185) |
| 2 | `patch.test.ts` „Hooks des Klons laufen nicht“ ohne Gegenprobe | `apps/worker/test/patch.test.ts` | Selbst mit ausführbarem Ordner beweist ein leerer Marker nichts, wenn der Hook gar nicht lauffähig wäre | **(a) Folge-Ticket** (klein): Gegenprobe wie in `push.test.ts` ergänzen | – |
| 3 | Zeitlimits unter `--cpus 4`/`--memory 8g` | `apps/worker/test/stack.ts` `waitFor` (8 s), Tests mit `sleep`/festen Fristen, `plugins/sandbox-docker/test/spawn.test.ts`, `runner.test.ts` (300 ms) | Viele Pakete parallel (pnpm -r, vitest-Worker) auf 4 CPUs; `intake.test.ts` ist durch #171 erledigt (Gruppe a, erledigt) | **(a) Folge-Ticket**: erst messen (`summary.md`, Zeilen „timed out“), dann nur die tatsächlich roten Fristen relativ zur Last (z. B. Faktor aus `QUINE_TEST_TIMEOUT_FACTOR`) anheben; Aussage der Tests nicht abschwächen | offen |
| 4 | `--pids-limit 4096` | Suite mit vielen Vitest-Workern, Next.js-Build | Eher unkritisch (Standard 4096); `pids.max` steht in der Diagnose | (b) nur falls die Diagnose Werte < 1000 zeigt | offen |
| 5 | tmpfs je 1 GB (ENOSPC) | `pnpm install` (Store in HOME/`~/.local/share/pnpm`), Next-Build, Playwright-Artefakte in `/tmp` | pnpm-Store (mehrere 100 MB) liegt standardmäßig unter HOME = tmpfs 1 GB | (b) Vorschlag: `PNPM_HOME`/`store-dir` im Arbeitsordner (`.pnpm-store`, ist gitignored/ausgeschlossen) statt neue Größen; erst bei ENOSPC im Log | offen |
| 6 | Read-only Wurzel | Schreiben nach `~/.cache`, `/root`, `/etc` | HOME ist tmpfs, daher schreibbar; alles andere nicht. Die Diagnose misst es | (c) bewusst so (Härtung) | offen |
| 7 | Netz nur über Allowlist | Tests, die ins Internet gehen: `integration.test.ts` mit `QUINE_TEST_INTERNET=1` (nur dort), `apps/web` (Next.js lädt Fonts?) | Ohne Allowlist-Eintrag kein Zugriff; `fonts.test.ts` liest nur Dateien | (b) Allowlist bei Bedarf per `QUINE_SUITE_ALLOW`; Prüfung der Fonts: Log | offen |
| 8 | UID ≠ Besitzer des Arbeitsordners | Dateirechte-Tests | Im Skript läuft der Container wie der Provider unter Linux mit der UID des Aufrufers; kein Test prüft `getuid`/`EACCES` (Suche in den Tests: kein Treffer). Unter macOS/Windows (1000:1000, Docker Desktop ordnet zu) bleibt es zu messen | – kein Befund aus dem Code | offen |
| 9 | `TZ`/`LANG` ungesetzt | Datums-/Zahlenformate | Suche nach `toLocale*`, `Intl.DateTimeFormat`, `getTimezoneOffset` in den Tests: nur `Intl.PluralRules` (locale-fest). Kein Befund | – | offen |
| 10 | Fehlende Werkzeuge | `python3`, `docker`, `curl` | `python3`: kein Test benutzt es. `docker`: fehlt im Image; `integration.test.ts` und `agent-claude-code/test/e2e-docker.test.ts` laufen per `describe.skipIf(!available)`, daneben steht je ein sichtbarer Block „… ohne Docker“, der prüft, dass der Fehler sauber gemeldet wird | **(c)** bewusst: Docker-in-Sandbox wäre ein Ausbruch aus der Härtung; die CI führt sie aus. Markierung ist schon da (benannte `skipIf`-Blöcke), kein stilles Überspringen | – |
| 11 | `plugins/storage-sqlite/test/multiprocess.test.ts` | `describe.skipIf(!built)` | Braucht gebautes `dist`; im Skript läuft `pnpm -r build` vor den Tests, also nicht übersprungen | – | offen |
| 12 | `/dev/shm` 64 MB, Chromium-Sandbox ohne Capabilities | e2e (`apps/web`, Playwright) | Chromium nutzt `/dev/shm`; 64 MB reichen oft nicht für größere Seiten, und die Chromium-Sandbox braucht Namespaces, die `--cap-drop ALL` verbietet. Hängt an #160; die Diagnose ruft `selftest.sh` auf. Die e2e-Specs selbst gehören nicht zu `pnpm test` und laufen im Skript **nicht** | (b) Vorschlag, falls `selftest.sh` rot: `--shm-size 512m` in `sandboxRunArgs` bzw. Playwright-Arg `--disable-dev-shm-usage` in der Projekt-Config; nur per Entscheidung | offen |

## Folge-Tickets

- Gegenprobe für „Hooks des Klons laufen nicht“ in `patch.test.ts` (Zeile 2).
- Zeitlimits nach echtem Lauf (Zeile 3), mit Messwerten.
- e2e (Playwright) als eigener Schritt des Skripts, sobald der Betreiber `selftest.sh` grün gesehen hat.

## Offene Fragen

1. Soll der Schritt „test“ des Skripts `pnpm test` unverändert sein? Umgesetzt ist `pnpm -r --no-bail --if-present test`, weil `pnpm test` (`pnpm -r`) nach dem ersten roten Paket abbricht und die Liste sonst unvollständig bliebe.
2. Das Skript legt den Git-Stand per `git clone --local --no-hardlinks` nach `data/sandbox-suite/<id>` (keine gemeinsamen Objekte mit dem Host) und legt geänderte sowie ungetrackte Dateien darüber (`git ls-files` + tar). Gelöschte, nicht committete Dateien sind in der Kopie noch vorhanden.

## Offener Punkt für den Betreiber

Der echte Lauf in einer Docker-Sandbox steht aus (diese Umgebung hat kein Docker). Einmal `scripts/sandbox-suite.sh` ausführen und die Spalte „Beleg“ sowie die Zeilen „Rote Tests“ der Zusammenfassung hier eintragen. Das ist kein Hindernis für den Merge: das Skript ist durch `bash -n`, ShellCheck (Test in `suite-plan.test.ts`, in der CI aktiv) und die Plan-Tests gegen den Provider abgesichert. Der e2e-Teil hängt am Image mit Chromium (#160).
