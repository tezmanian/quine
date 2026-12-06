# Runde 4 (plugins/sandbox-docker): offene Fragen und Grenzen

Stand: 2026-12-06. `pnpm typecheck` und `pnpm test` sind grün. Das SDK ist unverändert.

## Nicht verifiziert: kein laufender Docker-Dienst

Auf dem Rechner, auf dem ich gearbeitet habe, ist die Docker-CLI installiert, aber der Dienst (Docker Desktop) lief nicht. Deshalb sind die **acht Integrationstests übersprungen** (nur „ohne Docker: create scheitert sauber mit `docker_unavailable`“ läuft echt). Das heißt:

- Das **Dockerfile wurde nie gebaut**, das Image nie gestartet.
- Die Docker-Aufrufe (`run`, `network create --internal`, `network connect`, `exec`, `rm`) sind nur gegen einen Fake geprüft, der die Argumente aufzeichnet. Ob Docker jede Option so annimmt (z. B. `--tmpfs …uid=,gid=`, `--memory-swap`, `--mount …readonly`), ist ungeprüft.
- Dass `--internal` unter Docker Desktop und unter Linux wirklich jede Route nach außen sperrt und der Proxy allein hinauskommt, ist ungeprüft. Der Test dafür steht in `test/integration.test.ts`.

Bitte einmal auf einem Rechner mit laufendem Docker ausführen: `pnpm --filter @quine/plugin-sandbox-docker test` (der erste Lauf baut das Image, einige Minuten, braucht Internet; optional `QUINE_TEST_INTERNET=1`). Geprüft sind dagegen ohne Docker: der Egress-Proxy (echter Server, 36 Tests), der Git-Klon (echtes Git), die Eingabeprüfung, Aufräumen nach Fehlern und die Ausführung von `exec`/`destroy`.

## Auslegungen

1. **„Git-Worktree“ ist ein eigener Klon je Lauf**, kein `git worktree`. Ein echter Worktree teilt Objektspeicher und Refs mit einem gemeinsamen Repo; das müsste für Commits beschreibbar in den Container (ein Lauf könnte alle anderen beschädigen), und die `.git`-Datei zeigt auf einen Host-Pfad, den es im Container nicht gibt. Der Klon ist in sich geschlossen und isoliert; er kostet Platz und Zeit je Lauf (`cloneDepth` für flache Klone). Einverstanden, oder soll es ein gemeinsamer Cache plus Worktrees werden?
2. **Der Klon läuft auf dem Rechner des Workers**, nicht in der Sandbox. Deshalb gilt `networkAllow` nicht für das Klonen, und der Host muss `repoUrl` erreichen (mit Token aus `ScmProvider.cloneUrl`). Das Manifest nennt dafür kein `network`-Recht, weil die Hosts nicht vorher feststehen.
3. **`repoUrl`:** nur `https`/`http`/`ssh`/`git`/`user@host:pfad`; lokale Pfade nur mit `allowLocalRepos` (Tests), `ext::`-Transport nie. Nicht geprüft: ob die URL auf einen internen Host zeigt (SSRF vom Rechner des Workers aus). Soll die SCM-Schicht das ausschließen?
4. **Zeitlimit:** Exitcode `124` ist zugleich der Wert, den ein Befehl selbst zurückgeben könnte. Das Plugin hängt bei Zeitüberschreitung eine Zeile in `stderr` an.

## Grenzen der Netzsperre

- **Nur HTTP und HTTPS (Ports 80/443) über den Proxy.** Git über SSH, Datenbanken, beliebige TCP-Verbindungen gehen nicht. Push muss über HTTPS laufen. Das ist gewollt (fail closed), schränkt aber ein.
- **Hostnamen, nicht Inhalte.** Bei HTTPS sieht der Proxy nur Host und Port. Ein erlaubter Host mit Upload-Funktion (`github.com`, `*.githubusercontent.com`, Paket-Registries) taugt auch zum Hinausschleusen von Daten; die Allowlist ist so streng wie ihre Einträge. `networkAllow` sollte aus den Rechten der Plugins stammen (`PluginHost.permissionsOf`) und knapp bleiben.
- **Tools, die Proxy-Variablen ignorieren,** scheitern (kein Weg nach außen), statt am Proxy vorbeizukommen. Node (`fetch`), `git`, `npm`, `curl` beachten sie; für Node setzt das Image `NODE_USE_ENV_PROXY=1`.
- **Nicht behandelt:** IPv6 (die Netze haben keins), rootless Docker, Podman, Windows-Container. Auf Docker Desktop (Windows) muss der `workDir` in einem freigegebenen Pfad liegen.
- **Sandbox → Rechner des Workers:** Im internen Netz gibt es kein Gateway; der Test `die Sandbox erreicht den Rechner des Workers nicht` prüft `host.docker.internal` und die üblichen Gateway-Adressen, ist aber wie die anderen noch nie gelaufen.

## Für Runde 5 und 6 (Agent, Worker)

5. **Anmeldeordner nur lesend:** Das Plugin hängt Mounts schreibgeschützt ein und lehnt beschreibbare ab (außer unter `writableMountRoots`). Claude Code schreibt aber Sitzungsdaten und erneuerte Tokens nach `~/.claude`; das kann mit einem schreibgeschützten Ordner scheitern. Vorschlag: Der Worker kopiert den Anmeldeordner vor dem Lauf in ein temporäres Verzeichnis und hängt die Kopie ein, oder der Agent-Adapter setzt `CLAUDE_CONFIG_DIR` auf ein tmpfs und liest das Original nur. Das entscheidet sich beim echten Lauf in Runde 5.
6. **Push aus der Sandbox:** Dem Container fehlen Zugangsdaten zum Pushen (sie stehen bewusst nicht im Klon). Optionen: (a) Worker pusht auf dem Host nach dem Lauf (dann dürfen im Klon **keine** Git-Befehle ohne `-c core.hooksPath=/dev/null` laufen, weil der Agent `.git/hooks` beschreiben kann), (b) kurzlebiger Token per Umgebungsvariable und Credential-Helper im Container, `github.com` in `networkAllow`. Bitte in Runde 6/7 festlegen.
7. **Verwaiste Sandboxes:** `list()` nennt Container und Ordner, die nach einem Absturz übrig sind. Der Worker sollte beim Start `list()` aufrufen und alles, was nicht zu einem laufenden Job gehört, mit `destroy()` entfernen.
8. **Image:** Die CLIs werden mit `latest` installiert (Build-Argumente `CLAUDE_CODE_VERSION`, `CODEX_VERSION` zum Festlegen). Für reproduzierbare Läufe sollten Versionen oder ein Digest festgelegt werden. Das Image braucht beim Bauen Internet (npm, apt).
9. **Ressourcenstandards** (`4g` Speicher, 2 CPUs, 512 Prozesse, `/tmp` und Home je 1 GiB tmpfs) sind Schätzungen und über die Plugin-Konfiguration änderbar.

## Abhängigkeiten

Keine neuen Pakete. Das Plugin nutzt nur die Node-Standardbibliothek, die Programme `docker` und `git` und im Test `@quine/core` (Workspace).
