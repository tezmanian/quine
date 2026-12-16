# Entscheidung 0047: Automatisierungen je Projekt (Sicherheits-Audit → Tickets)

Stand: 2026-12-14 · **freigegeben durch den Betreiber (16.12.2026, 15:52); die offenen Punkte gelten mit den Annahmen dieses Entwurfs.** Anlass: Idee des Betreibers vom 14.12. Je Projekt soll es Automatisierungen geben, die auf einen Auslöser hin etwas prüfen und daraus Tickets machen. Erster Anwendungsfall ist ein Sicherheits-Audit, aus dem Tickets für Sicherheitsupdates entstehen. Umgesetzt wird erst nach der Freigabe, in eigenen Tickets. Bis dahin ohne Label `quine`.

## Ausgangslage

- Die Scorecard (`quality.audit.level`, `quality.audit.command`) wertet heute nur die JSON-Ausgabe von `pnpm audit --json` aus. Für PHP (`composer audit`), Python (`pip-audit`) und andere Ökosysteme funktioniert die Prüfung je PR deshalb nicht.
- Den Audit-Befehl fest einzubauen, ist falsch: Er ist je Sprache und Ökosystem anders (`pnpm audit --prod --json`, `composer audit --format=json`, `pip-audit -f json`, `osv-scanner --format json`). Der Befehl gehört ins Projekt, die Auswertung nicht.
- Das Plugin-SDK kennt den Erweiterungspunkt `trigger` (`TriggerSource`, Kommentar nennt `schedule`). `packages/plugin-sdk/src/index.ts` bleibt unverändert; reicht das Interface nicht, kommt nur ein Vorschlag in `inbox/`.
- Nur der Server schreibt in die Datenbank. Worker und Plugins im Worker benutzen die API.
- Verwandt: 0033 (Lernlauf nach Zeitplan, Vorbild für einen zeitgesteuerten Lauf ohne Aufgabe), #385/#448 (Tickets anlegen über die Tracker-Erweiterung), 0038 (Rechte).

## Entscheidung

### 1. Modell

Eine Automatisierung besteht aus drei Teilen:

- **Auslöser:** Zum Start *Zeitplan* und *nach Merge auf main*. Weitere (Webhook, manuell, Release) später.
- **Schritt:** Ein Befehl in der Sandbox auf dem Stand von `main`, ohne Zugangsdaten, mit Zeitlimit. Kein Agent.
- **Auswertung → Aktion:** Die Ausgabe wird geparst und ausgewertet. Aktionen: Tickets anlegen oder aktualisieren, kommentieren, benachrichtigen.

Grenzen, die für jede Art gelten: Eine Automatisierung legt nie selbst Code an und mergt nie. Sie erzeugt höchstens Tickets, Kommentare und Benachrichtigungen. Was daraus an Änderungen folgt, läuft über den normalen Weg mit Plan und Freigabe.

Einstellungen gibt es je Projekt und je Automatisierung. Standard ist überall **aus**. Eine Automatisierung hat einen Namen, einen Typ (zum Start `audit`), Auslöser, Befehl, Format und die Optionen der jeweiligen Aktion.

### 2. Erweiterbarkeit

Vorschlag: **eingebaute Typen im Server** hinter einer kleinen internen Registry. Ein Typ besteht aus:

- den erlaubten Auslösern,
- der Beschreibung des Schritts (Befehl, Zeitlimit, Umgebung),
- einem Auswerter, der die rohe Ausgabe in Befunde und Aktionen übersetzt.

Neue Arten (etwa Lizenzprüfung, Abhängigkeitsalter) sind dann ein neuer Eintrag in der Registry, ohne den Kern zu ändern.

Begründung gegen Plugins zum Start: Der Auswerter schreibt Tickets und Datenbank-Zustand, und nur der Server darf das. Ein Plugin im Worker müsste alles über die API tun, und das Interface dafür ist noch nicht entworfen. Der Zeitplan-Auslöser folgt dem Muster von `TriggerSource` (`id`, `start`, `stop`), ohne das SDK zu ändern. Reicht das SDK später für Plugin-Typen nicht, steht ein Vorschlag in `inbox/`; das ist ein Folgeschritt und nicht Teil dieser Entscheidung.

**Zusammenspiel Worker und Server:**

1. Der Server löst aus (Zeitplan oder Merge) und legt einen Lauf der Art „Automatisierung“ an. Er hält die Betriebszeiten ein (`schedule.windows`).
2. Ein Worker führt den Befehl in der Sandbox auf `main` aus und liefert rohe Ausgabe, Exit-Code, Dauer und Hinweise (Zeitlimit, Netz) über die API an den Server. Der Worker wertet nichts aus.
3. Der Server parst die Ausgabe mit dem gewählten Format, führt die Aktionen aus und schreibt Lauf, Befunde und Tickets in die Datenbank.

So bleibt die Regel „nur der Server schreibt“ erhalten, und die Auswertung ist ohne Sandbox testbar.

### 3. Formate statt freier Ausgabe

Der Befehl ist frei einstellbar, die Ausgabe wird über ein **gewähltes Format** mit festem Parser gelesen. Zum Start:

- `npm-audit` (npm und pnpm),
- `composer-audit`,
- `osv` (OSV-Scanner, deckt viele Ökosysteme ab, auch Python).

Alle Parser liefern dieselbe Form je Befund:

| Feld | Bedeutung |
| --- | --- |
| `package` | Paketname |
| `version` | betroffene Version |
| `severity` | `low`, `moderate`, `high`, `critical` (unbekannt → `moderate`, mit Vermerk) |
| `advisoryId` | Advisory-ID (GHSA, CVE, OSV-ID); fehlt sie, wird eine stabile ID aus Paket und Titel gebildet |
| `fixedVersion` | behobene Version, wenn bekannt |
| `path` | Abhängigkeitspfad, wenn bekannt |

Regeln:

- Kein Format „beliebige Ausgabe, der Agent liest sie“. Neue Formate sind neue Parser im Server.
- Fremder Text (Titel, Beschreibung, Paketnamen) gilt als Daten: Größenlimit je Feld und je Ausgabe, Kürzung mit Hinweis, Steuerzeichen und Links entfernt, im Ticket in einem Block mit Zaun, dessen Länge Backticks im Text berücksichtigt. Der Text gelangt nie in einen Prompt.
- Ausgabe, die der Parser nicht lesen kann (kaputtes JSON, falsches Format, Exit-Code ohne Ausgabe), ist ein **Fehler** des Laufs, nie „0 Befunde“. Exit-Code ≠ 0 mit gültiger Ausgabe ist normal, denn die Werkzeuge melden Befunde so.
- Die genauen Ausgabeschemata sind beim Bau gegen echte Ausgaben der Werkzeuge zu prüfen; Beispielausgaben kommen als Testdaten ins Repo.

### 4. Tickets

- **Ein Ticket je Befund** (Vorschlag) oder ein **Sammelticket je Lauf** (Option `grouping = finding | run`). Je Befund bleibt Duplikaterkennung und Erledigung einfach; das Sammelticket hilft bei sehr vielen Befunden.
- **Duplikate** werden über die Advisory-ID erkannt. Das Ticket trägt einen Marker mit Automatisierung, Advisory-ID und Paket. Gefunden wird ein offenes Ticket über den Marker (nicht über Titeltext). Ist ein offenes Ticket da, wird es aktualisiert (neue Versionen, Pfad), nicht neu angelegt. Ein Marker allein macht ein Ticket nicht zu einem Quine-Ticket: Es zählt nur, was der Quine-Account angelegt hat oder was unser eigener Anlegeaufruf zurückgab.
- **Behobene Befunde:** Taucht ein Befund im nächsten erfolgreichen Lauf nicht mehr auf, bekommt sein Ticket einen Kommentar („nicht mehr gefunden in Lauf …“). Schließen ist Sache des Menschen (oder des PRs, der das Update enthält).
- Anlegen ist idempotent: Wird ein Lauf wiederholt, entstehen keine doppelten Tickets.
- **Einstellungen:**
  - Mindest-Schweregrad (Vorschlag `high`),
  - Milestone,
  - Labels,
  - Label `quine` (Standard **aus**; dann nimmt Quine das Ticket nicht selbst auf),
  - Obergrenze an neuen Tickets je Lauf (Vorschlag 5); der Rest wird im Lauf-Protokoll aufgeführt und über einen Hinweis-Kommentar bzw. eine Benachrichtigung gemeldet.

### 5. Scorecard

Die Scorecard nutzt **dieselben Parser**. Dazu kommt `quality.audit.format` (Standard `npm-audit`, damit das bisherige Verhalten bleibt). `quality.audit.command` bleibt der Befehl; bei `composer-audit` oder `osv` funktioniert die Prüfung je PR damit auch für PHP und andere Ökosysteme. Vorschlag: Die Parser liegen in einem gemeinsamen Modul im Server, die Scorecard ruft nur den Parser auf. Die Scorecard erzeugt weiterhin keine Tickets; das ist Sache der Automatisierung. Unlesbare Ausgabe ist auch hier „Prüfung nicht ausgeführt“, nicht „0 Befunde“. Die Texte für die neue Einstellung kommen in de und en.

### 6. Betrieb

- **Gesperrtes Netz:** Ist das Netz der Sandbox gesperrt oder erreicht das Werkzeug seine Datenbank nicht, läuft die Automatisierung nicht oder bricht ab. Der Lauf steht als „nicht ausgeführt“ mit Grund da, nie als „0 Befunde“. Es entstehen keine Kommentare „behoben“ aus einem solchen Lauf.
- **Kosten:** Kein Agent nötig, nur Rechenzeit der Sandbox. Das Zeitlimit begrenzt sie.
- **Rechte (0038):** Wer Automatisierungen anlegen, ändern oder auslösen darf, richtet sich nach den Projektrechten. Die Prüfung gilt an allen Einstiegen (REST, MCP, Chat); ein Token mit Höchstrolle (`tokenMax`) kann sie nicht überschreiten. Je Pfad gibt es einen Test, der die Ablehnung beweist.
- **Audit-Log:** Anlegen, Ändern, Auslösen und Löschen einer Automatisierung sowie angelegte Tickets stehen im Audit-Log. Werte von Geheimnissen werden nie gespeichert.
- **Betriebszeiten:** Zeitplan-Läufe respektieren `schedule.windows`; außerhalb des Fensters wird nachgeholt, sobald es öffnet, höchstens einmal je Automatisierung.
- **Sicherheit des Schritts:** keine Zugangsdaten in der Sandbox, Zeitlimit, Größenlimit der Ausgabe, kein Schreibzugriff auf das Repo.
- **Fehlerbehandlung:** Fehler gehen an den Aufrufer zurück; ein Auslöser gilt erst nach Erfolg als abgearbeitet. Wiederholungen sind zeitbasiert, damit kurze Ausfälle überstanden werden.

## Bausteine

Reihenfolge, je ein Pull Request:

- **A: Gerüst** (server, worker): Registry, Einstellungen je Projekt (Standard aus, Texte de/en), Auslöser Zeitplan und nach Merge, Lauf der Art „Automatisierung“, Schritt in der Sandbox mit Zeitlimit, Übergabe der Ausgabe über die API, Audit-Log, Rechte.
- **B: Audit-Parser** (server): gemeinsames Parser-Modul mit `npm-audit`, `composer-audit`, `osv`, Typ `audit`, Tickets (Duplikate, Kommentar bei behoben, Obergrenze, Schweregrad, Labels), Testdaten aus echten Ausgaben.
- **C: Web-UI** (web): Verwaltung der Automatisierungen, Anzeige von Läufen und Befunden, Hinweis „nicht ausgeführt“.
- **D: Scorecard** (server, web): `quality.audit.format`, Nutzung der gemeinsamen Parser.

Bei jedem Baustein werden `SPEC.md` und `ARCHITECTURE.md` angepasst.

## Offene Punkte für den Betreiber

1. Eingebaute Typen im Server statt Plugins – Vorschlag: ja, Plugins als Folgeschritt.
2. Ein Ticket je Befund oder Sammelticket – Vorschlag: je Befund, Sammelticket als Option.
3. Mindest-Schweregrad und Obergrenze je Lauf – Vorschlag: `high` und 5.
4. Label `quine` an erzeugten Tickets – Vorschlag: Standard aus.
5. Zeitplan-Ausdruck (Cron oder feste Intervalle wie täglich/wöchentlich) – Vorschlag: feste Intervalle, Cron später.
6. Weitere Formate (`pip-audit`, Cargo, Go) – Vorschlag: zunächst über `osv`, eigene Parser bei Bedarf.
7. Wer Automatisierungen ändern darf – Vorschlag: wer Projekteinstellungen ändern darf (0038).
8. Verhalten bei nicht erreichbarem Netz – Vorschlag: „nicht ausgeführt“ melden, ein Wiederholungsversuch zeitbasiert, dann Benachrichtigung.

## Nicht Teil dieser Entscheidung

- Automatische Updates ohne Ticket und Plan-Freigabe.
- Plugin-Schnittstelle für Automatisierungstypen.
- Änderungen an `packages/plugin-sdk` und an `.github/workflows`.
- Eigene Schwachstellen-Datenbank; Quine nutzt, was die Werkzeuge liefern.
