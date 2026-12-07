# Entscheidung 0019: Einstellungen in der Web-UI, Sicherung von Läufen

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: #18 (Deployment) war fertig umgesetzt, der Push scheiterte am fehlenden Token-Recht „Workflows“. Weil die Sandbox nach jedem Job entfernt wird, war die Arbeit einer Stunde verloren. Außerdem sollen Betriebswerte (gleichzeitige Jobs, Zeitlimit) in der Web-UI einstellbar sein statt nur über `.env` und `worker-plugins.json`.

Drei Bausteine, je ein Pull Request, in dieser Reihenfolge: **A** Patch gescheiterter Läufe, **B** Einstellungen, **C** Zwischenstände sichern und weitermachen. Keine Änderung am SDK.

## A. Patch gescheiterter Läufe

1. **Wann:** Scheitert ein `build`-Job, nachdem die Sandbox angelegt wurde, erzeugt der Worker vor dem Entfernen der Sandbox einen Patch aller Änderungen im Klon. Das gilt für jeden Grund: Agent, Zeitlimit, Abbruch, Commit, Push, PR. Gibt es keine Änderungen, entsteht kein Patch.
2. **Wie:** auf dem Host im Klon, nur lesend, mit `--no-ext-diff --no-textconv`:
   - Wurde schon committet: `git format-patch --stdout <basis>..HEAD`.
   - Sonst: `git add -A` mit dem Index in einer temporären Datei (`GIT_INDEX_FILE`), dann `git diff --cached --binary <basis>`.
   - Dateien unter `.quine/` sind ausgenommen.
   - Höchstens 20 MB (`QUINE_PATCH_MAX_BYTES`). Ist der Patch größer, wird er nicht hochgeladen; der Lauf bekommt dann einen Hinweis.
3. **Hochladen:** `POST /worker/jobs/:id/patch` mit `Content-Type: application/octet-stream`, Header `X-Quine-Lock-Token`, **vor** `fail`.
   - Der Server prüft den Token wie bei den Ereignissen und speichert die Datei als `<dataDir>/runs/<runId>/changes.patch`, atomar über eine temporäre Datei.
   - Nur der Server schreibt. Der Worker schreibt nichts in seinen Datenordner.
   - Scheitert das Hochladen, wird der Job trotzdem mit `fail` gemeldet; das Hochladen wird geloggt (ohne Inhalt).
4. **Secrets:** Der Patch enthält nur Änderungen am Repo. Vor dem Hochladen prüft der Worker ihn auf die bekannten Secret-Werte (`secretsOf`). Findet er einen, lädt er nichts hoch und meldet „Patch enthält ein Secret und wurde verworfen“.
5. **API und UI:**
   - `GET /api/runs/:id/patch` liefert die Datei (`Content-Disposition: attachment; filename="quine-<taskId>-<runId>.patch"`), `DELETE /api/runs/:id/patch` löscht sie.
   - `GET /api/runs/:id` meldet `patch: { bytes, createdAt } | null`. Das steht nicht in der Datenbank, der Server liest es aus der Datei.
   - Die Web-UI zeigt beim gescheiterten Lauf „Änderungen als Patch herunterladen“, „Patch löschen“ und eine kurze Anleitung (`git am` bzw. `git apply`).
6. **Aufbewahrung:** Der Patch bleibt, bis er in der UI gelöscht wird. Läufe selbst werden nicht gelöscht, sie sind der Verlauf der Aufgabe; das SDK hat dafür auch kein `delete`.
7. Tests: Patch bei jedem Fehlergrund, kein Patch ohne Änderungen, Größengrenze, Secret im Patch, falscher Token (409), Download und Löschen.

## B. Einstellungen in der Web-UI

1. **Speicher:** `<dataDir>/settings.json`, nur der Server schreibt (atomar). Keine SDK-Änderung; ein Wechsel in die Datenbank ist später möglich, ohne die API zu ändern.
2. **Erste Einstellungen:**

   | Schlüssel | Bedeutung | Bisher |
   |---|---|---|
   | `worker.concurrency` | gleichzeitige Jobs je Worker | `QUINE_WORKER_CONCURRENCY` |
   | `agent.timeoutMs` | Höchstdauer eines Agent-Laufs | `timeoutMs` in `worker-plugins.json` |
   | `snapshot.intervalMs` | Zwischenstand sichern (Baustein C), 0 = aus | neu |

   Für `snapshot.intervalMs` gibt es zusätzlich Werte je Projekt (`projects.<projectId>.snapshot.intervalMs`).
3. **Vorrang:** Wert aus der UI vor Umgebung bzw. Datei vor Standard. Die UI zeigt bei jedem Wert, woher er kommt, und hat „Zurücksetzen“.
4. **API:** `GET /api/settings`, `PATCH /api/settings` mit Prüfung über zod und klaren deutschen Meldungen. Für den Worker: `GET /worker/settings` (Bearer-Token des Workers). Er fragt alle 60 s und zusätzlich vor jedem `claim`.
5. **Wirkung ohne Neustart:**
   - `concurrency` gilt sofort für neue Jobs; laufende Jobs werden nie abgebrochen.
   - `agent.timeoutMs` gilt ab dem nächsten Lauf. Der **Worker** setzt das Zeitlimit selbst durch: Nach Ablauf ruft er `adapter.cancel(runId)` auf und meldet den Lauf als gescheitert mit „Zeitlimit erreicht (<Minuten> min, Einstellung agent.timeoutMs)“. Das funktioniert mit jedem Agent und braucht kein SDK-Feld. `timeoutMs` des Plugins bleibt die harte Obergrenze; der Standard im Plugin `agent-claude-code` steigt dafür auf 4 Stunden. Der Standard der Einstellung ist 2 Stunden.
6. **Web-UI:** neuer Menüpunkt „Einstellungen“ mit Abschnitten (zunächst „Worker und Agent“, „Sicherung“), so gebaut, dass später weitere Abschnitte dazukommen: Sandbox-Grenzen, Abfrage-Intervalle, Anmeldung und Benutzer aus Entscheidung 0017. Ändern dürfen später nur Admins (0017). Bis dahin gilt der Schutz der Web-UI wie heute.

## C. Zwischenstände sichern und weitermachen

1. **Sicherungs-Branch:** `quine-wip/<taskId>` (nicht `quine/<taskId>`). Der Worker legt auf dem Host einen Commit des aktuellen Stands an und pusht ihn dorthin. Er nutzt dafür den Index in einer temporären Datei; der Arbeitsordner des Agents bleibt unberührt, `.quine/` ist ausgenommen.
2. **Force-Push** ist **nur** auf `quine-wip/*` erlaubt (`--force-with-lease`). Für alle anderen Branches bleibt es bei „kein Force“ (Entscheidung 0011). Ein Test sichert beides ab.
3. **Wann:** alle `snapshot.intervalMs` (Standard 10 Minuten; 0 = aus), nur wenn sich seit der letzten Sicherung etwas geändert hat, und nie gleichzeitig mit einem laufenden Git-Befehl des Workers. Scheitert eine Sicherung, läuft der Agent weiter; die Meldung kommt als Ereignis in den Lauf.
4. **CI:** Workflows der Repos laufen auf `quine-wip/*` nicht, wenn `push` wie bisher auf `main` beschränkt ist. Die Anleitung weist darauf hin, dass ein Workflow mit `push` ohne Branch-Filter dort liefe.
5. **Weitermachen:** Gibt es beim nächsten `build`-Lauf derselben Aufgabe einen Sicherungs-Branch, übernimmt der Worker dessen Änderungen in den neuen Klon von `quine/<taskId>`, als nicht committete Änderungen (Diff zur Basis anwenden). Der Agent bekommt im Prompt den Hinweis: „Ein früherer Lauf hat bereits gearbeitet; die Änderungen liegen im Arbeitsordner. Prüfe den Stand und mach weiter.“
6. **Aufräumen:** Nach erfolgreichem PR und beim Abbruch der Aufgabe löscht der Worker den Sicherungs-Branch. Branch löschen ist auf `quine-wip/*` beschränkt.
7. Tests: Sicherung im Intervall, keine Sicherung ohne Änderung, kein Force außerhalb von `quine-wip/*`, Weitermachen mit Stand, Aufräumen, fehlgeschlagene Sicherung bricht nichts ab.

## Dokumentation

SPEC.md und ARCHITECTURE.md (Worker-API, Einstellungen, Sicherung). Dazu `docs/betrieb.md`, sobald es existiert: Hinweis auf `quine-wip/*` und dazu, welche Rechte das Token braucht.
