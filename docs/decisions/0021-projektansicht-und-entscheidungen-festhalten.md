# Entscheidung 0021: Projektansicht mit Einstellungen, Entscheidungen festhalten

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass:

- Einstellungen je Projekt gibt es bisher nur verstreut. Am Projekt selbst stehen Stufe, Label, Tracker und parallele Läufe. In `settings.json` steht `snapshot.intervalMs` je Projekt. Die Web-UI hat dafür keine eigene Projektseite. Es werden mehr Einstellungen je Projekt dazukommen.
- Bei #31 hat der Betreiber im Ablehnungsgrund einen Nachtrag zu Entscheidung 0017 freigegeben (SDK-Erweiterung für den Speicher). Der stand danach nur im Issue. Solche Entscheidungen sollen im Repo landen, und das soll Quine tun, nicht der Mensch nebenher.

Zwei Bausteine, je ein Pull Request, in dieser Reihenfolge. Keine SDK-Änderung.

## A. Projektansicht und Einstellungen je Projekt

1. **Register der Einstellungen im Server** (`apps/server/src/settings.ts`): Jede Einstellung ist ein Eintrag mit Schlüssel, Bereich (`global`, `project` oder beides), zod-Schema, Standard, Beschriftung, Beschreibung, Einheit und Abschnitt.
   - Die vorhandenen drei Einstellungen ziehen dorthin um. `GLOBAL_KEYS`/`PROJECT_KEYS` und die fest verdrahteten Schemas entfallen.
   - Eine neue Einstellung braucht künftig nur einen Eintrag im Register; API, Prüfung und UI folgen daraus.
   - `GET /api/settings` liefert das Register (ohne Schema, mit Typ und Grenzen) mit aus.
2. **Vorrang je Projekt:** Projektwert vor globalem UI-Wert vor Wert des Workers (Umgebung/Datei) vor Standard. Bei Einstellungen nur mit Bereich `project` entfällt der globale Wert. Die UI zeigt die Quelle wie bisher.
3. **Felder am Projekt** (`automation`, `intakeLabel`, `trackerPlugin`, `maxParallelRuns`, Name) bleiben in der Datenbank. In der UI stehen sie aber auf derselben Einstellungsseite des Projekts, im Abschnitt „Allgemein“. Für den Menschen gibt es einen Ort, technisch bleiben es zwei Speicher.
4. **API:** `GET /api/projects/:id/settings` (Register-Einträge mit Bereich `project`, Werte, Quelle, plus die Projektfelder) und `PATCH /api/projects/:id/settings` (`null` setzt einen Wert zurück; unbekannte Schlüssel → 400; Projektfelder werden über den vorhandenen `updateProject` geändert, mit dessen Prüfungen).
5. **Web-UI:** neue Seite `/projects/[id]` mit Unterseiten bzw. Reitern:
   - **Übersicht:** Repo, Tracker, Stufe und die Aufgaben dieses Projekts (Board-Ausschnitt oder Liste mit Status).
   - **Einstellungen:** Abschnitte aus dem Register („Allgemein“, „Sicherung“, „Entscheidungen“ ab Baustein B), aufgebaut wie die globale Seite „Einstellungen“ und mit derselben Komponente.

   Die Projektliste verlinkt auf die Projektseite. Das bisherige Bearbeiten-Formular in der Liste entfällt zugunsten der Projektseite. Auf der globalen Seite „Einstellungen“ verschwinden die Werte je Projekt; dort steht ein Hinweis „Werte je Projekt: auf der Seite des Projekts“.
6. `settings.json` bleibt im Format rückwärtskompatibel: `projects.<id>.<schlüssel>`.
7. Tests: Register (neue Einstellung nur per Eintrag), Vorrang je Projekt, API inklusive Projektfelder, UI-Logik (Formular aus dem Register), bestehende Tests der globalen Einstellungen bleiben grün.

## B. Entscheidungen des Betreibers im Repo festhalten

1. **Einstellungen je Projekt** (Register, Abschnitt „Entscheidungen“):
   - `decisions.record`: `off` | `on`. Standard `off`; für das Projekt quine setzt der Betreiber `on`.
   - `decisions.path`: Ordner im Repo, Standard `docs/decisions`.
2. **Was festgehalten wird:** Begründungen und Festlegungen, die der Mensch zum Plan gibt, also Ablehnungsgründe (`Plan.approval.comment` abgelehnter Pläne) und Hinweise bei der Freigabe (`Plan.approval.comment` des freigegebenen Plans). Das gilt aus Web-UI und Ticket gleichermaßen. Ohne solchen Text gibt es nichts festzuhalten.
3. **Wie:** Der Server gibt den wirksamen Wert der beiden Einstellungen im `claim` an den Worker mit. Ist `decisions.record = on` und gibt es solche Texte, bekommt der **build**-Prompt einen zusätzlichen Auftrag:
   - Die Festlegungen des Betreibers zu dieser Aufgabe im Ordner `decisions.path` festhalten.
   - Nennt ein Text eine bestehende Entscheidung (z. B. „Nachtrag zu Entscheidung 0017“), als Abschnitt `## Nachtrag <Datum> (Aufgabe <Titel>)` am Ende dieser Datei.
   - Sonst als neue Datei mit der nächsten freien Nummer im Format der vorhandenen Dateien.
   - Inhalt sachlich und knapp: was festgelegt wurde, Anlass, wer (`approval.by`); nichts erfinden, nichts weglassen, was der Text festlegt.
   - Die Änderung kommt in denselben PR wie die Umsetzung und wird mit ihr geprüft.
4. Im Ordner `decisions.path` ändert der Agent **nur** in diesem Sinne: Er schreibt Nachträge oder neue Dateien und ändert keinen bestehenden Text darüber hinaus. Das steht im Prompt. Den Rest prüft der Mensch im PR.
5. **Kein Ersatz für die Regel in `AGENTS.md`:** Freigaben zum SDK stehen weiterhin in Entscheidungen. Der Unterschied ist nur, dass Quine sie jetzt selbst aus dem Freigabe-Text überträgt.
6. Tests: Prompt mit und ohne Einstellung, mit Ablehnungsgrund und mit Hinweis bei der Freigabe, Pfad aus der Einstellung, kein Auftrag ohne Texte; Weitergabe im `claim`.

## Dokumentation

SPEC.md und ARCHITECTURE.md (Register, Projektseite, Prompt-Auftrag). In `AGENTS.md` ergänzt Baustein B einen Satz: Nachträge in `docs/decisions` schreibt der Agent nur auf Anweisung im Prompt.
