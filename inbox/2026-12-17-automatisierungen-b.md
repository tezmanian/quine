# Automatisierungen, Baustein B: Annahmen und offene Punkte

Zu `docs/decisions/0047-automatisierungen.md` (Baustein B, Audit-Parser und Tickets). Die Entscheidung bleibt unverändert.

## Nachweise der Ausgabeschemata

- **`npm-audit` (npm 10, Berichtsversion 2):** lokal erzeugt (`npm audit --json` in einem Wegwerf-Projekt mit `minimist@1.2.0`), Testdaten `apps/server/test/fixtures/audit/npm-audit.json` unverändert.
- **`npm-audit` (pnpm 9.15, älteres Format `advisories`/`actions`):** lokal erzeugt (`pnpm audit --json` im Repo), auf vier Meldungen gekürzt, `found_by`/`reported_by` entfernt: `pnpm-audit.json`.
- **`composer-audit`: nicht lokal erzeugt.** `composer` fehlt in der Sandbox. `composer-audit.json` ist nach der Dokumentation von `composer audit --format=json` nachgebaut (`advisories` je Paket mit `advisoryId`, `packageName`, `affectedVersions`, `title`, `cve`, `link`, `sources`, optional `severity`; leere Liste als `[]`). Vor dem Produktiveinsatz gegen eine echte Ausgabe prüfen.
- **`osv`: nicht lokal erzeugt.** `osv-scanner` fehlt. `osv.json` ist nach der Dokumentation von `osv-scanner --format json` nachgebaut (`results[].packages[].vulnerabilities`, `groups[].max_severity`, `affected[].ranges[].events`). Vor dem Produktiveinsatz gegen eine echte Ausgabe prüfen.

## Annahmen beim Bau

1. **Evaluate bleibt synchron, Tickets sind ein zweiter Schritt.** Die Registry-Schnittstelle (`evaluate`) liefert zusätzlich `findings`; die Aktionen laufen in `Automations.complete` über `AuditTickets.apply`. So bleiben Scheduler und Tests aus Baustein A unverändert.
2. **Abgeschnittene Ausgabe = Fehler.** Hat der Worker bei 200 000 Zeichen abgeschnitten, ist der Lauf `error`, weil eine unvollständige Liste Befunde fälschlich als behoben meldete. Sehr große Berichte brauchen dann einen Befehl mit kleinerer Ausgabe (z. B. `--prod`).
3. **Version bei npm ≥ 7 und Composer** ist der betroffene Bereich (`range`, `affectedVersions`), weil diese Werkzeuge die installierte Version nicht nennen.
4. **Neue Einstellung `automations.audit.createTickets` (Standard aus)** zusätzlich zu den in der Entscheidung genannten, damit der erste Lauf nur Befunde protokolliert. Ein Lauf mit „Tickets aus“ ist `ok`, mit Vermerk.
5. **Offenes Ticket erkennen** (Entwurfspunkt): Die Tracker-Schnittstelle kennt kein „offen“. Es gilt `getNativeStatus` mit Kategorie `done` als erledigt; ohne Auskunft des Trackers gilt ein Ticket als offen (dann bleibt ein geschlossenes Ticket zugeordnet und der Befund bekommt kein neues). Besteht der Befund nach einem von Menschen geschlossenen Ticket weiter, entsteht ein neues Ticket (Zähler `n` im Marker).
6. **Befunde über der Obergrenze** bekommen kein Ticket im Lauf; sie sind im Lauf-Protokoll (`findingList`, höchstens 50) und beim nächsten Lauf kommt der nächste Teil dran. Hinweis-Kommentar höchstens einmal je Lauf am ersten angelegten Ticket (bei Sammelticket steht die Zahl im Ticket selbst).
7. **Kommentare sind höchstens einmal, aber nicht exakt einmal:** „Nicht mehr gefunden“ wird vor dem Kommentieren als gesetzt gemerkt; bricht der Server dazwischen ab, fehlt der Kommentar (kein doppelter). Scheitert nur der Aufruf, wird die Marke zurückgenommen und der nächste Lauf versucht es erneut. Kommentare zu geänderten Angaben können nach einem Abbruch zwischen Kommentar und Speichern doppelt erscheinen.
8. **Sammelticket:** bekannte Befunde stehen nicht noch einmal darin; Änderungen einzelner Befunde im Sammelticket werden nicht kommentiert.
9. **„Netz“-Hinweis je Format (Annahme 6 aus Baustein A):** Der Worker erkennt Netzfehler bereits allgemein (`apps/worker/src/automation.ts`: u. a. `dial tcp … lookup`, `could not resolve host`, `no such host`, `curl error 6`). Muster für `api.osv.dev` und `repo.packagist.org` brauchen keine eigene Zeile; `apps/worker` ist deshalb unverändert.
10. **Der Server liest die Ausgabe nach dem Schwärzen** (`redact`), damit kein Token in Befund, Ticket oder Kommentar gelangt.

## Nicht in Baustein B

- **Benachrichtigung nach fehlgeschlagener Wiederholung** (Entscheidung Abschnitt 6, offen seit Baustein A): Das Modul Benachrichtigungen hat dafür kein Ereignis. Es wurde nicht gebaut; Vorschlag: ein Ereignis `automation.failed` (nach `MAX_ATTEMPTS`) im Benachrichtigungs-Modul, Folgeticket.
- Web-UI für Läufe und Befunde (Baustein C): `GET …/runs` liefert die neuen Felder schon; die Texte der neuen Einstellungen (de/en) sind enthalten.
- Scorecard (Baustein D): Die Parser stehen in `audit-parsers.ts` bereit.
