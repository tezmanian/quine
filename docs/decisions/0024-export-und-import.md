# Entscheidung 0024: Export und Import zwischen Quine-Instanzen

Stand: 2026-12-08 · freigegeben durch den Betreiber. Anlass: Projekte, Einstellungen und Verlauf sollen auf eine andere Instanz umziehen können (z. B. vom Laptop auf den Server, #59).

## Grundsatz

**Alles ist exportierbar, ausgewählt wird beim Export.** Der Export ist eine Datei aus der Web-UI, der Import lädt sie auf der Ziel-Instanz hoch und zeigt **vorher eine Vorschau**; der Admin entscheidet je Projekt. **Secrets verlassen die Instanz nie.** Nur der Server liest und schreibt; es gibt keinen direkten Zugriff auf die Datenbank.

## Was ausgewählt werden kann

| Bereich | Inhalt | Nie enthalten |
|---|---|---|
| **Projekte** (je Projekt wählbar) | Projekt (Repo, Plugins, Stufe, `maxParallelRuns` …) und seine Werte aus dem Register | – |
| … je Projekt zusätzlich **Aufgaben** | Aufgaben, Pläne mit Entscheidungen, Läufe (Status, Tokens, Dauer, PR), Zustand je Aufgabe aus `intake.json`, `ci.json`, `reviews.json`, Patches gescheiterter Läufe | Jobs und Sperren |
| … je Projekt zusätzlich **Lauf-Ereignisse** | Live-Log der Läufe aus `<dataDir>/runs/` (kann groß sein, deshalb eigener Haken) | – |
| **Globale Einstellungen** | globale Werte aus `settings.json` | Meldungen der Worker |
| **Plugin-Konfiguration** | `plugins.json` (Konfiguration und an/aus je Plugin) | Werte von Secrets |
| **Benutzer und Rollen** | Benutzer, Rolle, gesperrt, Identitäten (Anbieter, Subject, Login) | Sitzungen, Login-States, Passwort-Hashes von auth-local |

Aufgaben gehören immer zu ihrem Projekt; ohne das Projekt gibt es keine Aufgaben im Export.

## Format

- Eine Datei `quine-export-<JJJJ-MM-TT>.json.gz` (gzip über `node:zlib`, keine neue Abhängigkeit).
- Inhalt: `{ format: "quine-export", version: 1, exportedAt, source: { quineVersion }, included: [...], global?, plugins?, users?, projects: [{ project, settings, tasks?: [{ task, plans, runs, state, patches? , events? }] }] }`.
- IDs bleiben erhalten (UUIDv7). Der Import prüft das Format mit zod; unbekannte `version` → Abbruch mit klarer Meldung.
- Obergrenze beim Hochladen 200 MB (gepackt); größer → Meldung, ohne Lauf-Ereignisse erneut exportieren.

## Secret-Schutz

- Exportiert werden nur Daten aus Datenbank und Datenordner, nie `.env` oder die Umgebung.
- Vor dem Ausliefern prüft der Server die fertige Datei (entpackt) auf alle bekannten Secret-Werte (Secrets der geladenen Plugins laut Manifest, `QUINE_WORKER_TOKEN`, `QUINE_UI_TOKEN`, `QUINE_WEB_PASSWORD`; gleiche Formen wie im Worker, #37/#66). Treffer → kein Export, Meldung mit dem Namen des Secrets, nie dem Wert.

## Import

1. **Hochladen → Vorschau** (`POST /api/import/preview`, schreibt nichts): je Projekt „neu“ oder „existiert schon“ (gleiches Repo, Vergleich wie `githubRepoOf`), Zahl der Aufgaben; fehlende Plugins auf dem Ziel (Projekt wird übernommen, ist aber erst mit dem Plugin lauffähig: Warnung); Benutzer neu oder vorhanden (gleiche Identität Anbieter + Subject); Unterschiede bei globalen Einstellungen und `plugins.json`.
2. **Entscheidung je Eintrag** in der Web-UI:
   - Projekt neu: übernehmen oder überspringen.
   - Projekt existiert: überspringen oder **Einstellungen überschreiben**. Aufgaben werden dann nur ergänzt, wenn ihre ID noch nicht existiert; vorhandene Aufgaben bleiben unverändert.
   - Globale Einstellungen, `plugins.json`: je übernehmen ja/nein.
   - Benutzer: neue anlegen; bei vorhandenen bleibt die Rolle, außer „Rolle übernehmen“ ist gewählt.
3. **Anwenden** (`POST /api/import`, mit der Datei und den Entscheidungen): Datenbank in **einer Transaktion**; danach die Dateien (Lauf-Ereignisse, Patches, Einträge in `intake.json`/`ci.json`/`reviews.json`, `settings.json`, `plugins.json`) atomar wie bisher. Gleiche ID mit anderem Inhalt → Eintrag übersprungen und im Bericht genannt. Ergebnis ist ein Bericht (übernommen, übersprungen, Warnungen).
4. **Unterbrochene Arbeit:** Aufgaben in `planning` oder `running` und Läufe in `queued`/`running`/`limit-paused` kommen als `failed` mit Grund „beim Umzug unterbrochen“ an; „Erneut versuchen“ geht wie sonst. Alle anderen Status bleiben, auch `in-review` (die PR-Abfrage läuft auf dem Ziel weiter).
5. **Benutzer von auth-local** kommen ohne Passwort an und brauchen ein Zurücksetzen durch einen Admin (0023); die Vorschau sagt das.

## Doppelte Arbeit

Laufen Quelle und Ziel gleichzeitig mit demselben Tracker, nehmen beide dieselben Tickets an. Die Vorschau warnt deutlich: „Quelle danach stoppen oder dort die Ticket-Annahme abschalten (`QUINE_INTAKE_POLL_MS=0`)“. Ein Abschalten je Projekt kommt später.

## Rechte und Protokoll

- Nur `admin`. Routen in `ROUTE_ACCESS` und als UI-Aktion `transferData` in `UI_ACTIONS` (#78).
- Export und Import schreiben eine Zeile ins Log (wer, wann, welche Bereiche, wie viele Einträge), nie Inhalte.

## SDK

Keine Änderung nötig: `Repo.list` und `Repo.insert` (mit vorgegebener ID) und `AuthStore` reichen. Fehlt beim Umsetzen etwas, kommt ein Vorschlag nach `inbox/`.

## Später

Export per CLI und API für Backups; Abschalten der Ticket-Annahme je Projekt; Export gezielt einzelner Aufgaben.
