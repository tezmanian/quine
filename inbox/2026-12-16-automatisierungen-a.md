# Automatisierungen, Baustein A: Annahmen und offene Punkte

Zu `docs/decisions/0047-automatisierungen.md` (Baustein A, Gerüst). Die Entscheidung bleibt unverändert.

## Annahmen beim Bau

1. **Datei-Speicher statt Datenbank-Tabelle.** Das SDK (`StorageProvider`) darf nicht erweitert werden. Definitionen und Läufe liegen deshalb unter `<dataDir>/projects/<id>/automations.json` und `automation-runs.json` (Muster Analyzer/Vorschläge). Folge: Sie sind nicht Teil von Export/Import der Datenbank. Soll das später in die Datenbank, braucht es einen Vorschlag für das SDK (neues Repo `automations`/`automationRuns`).
2. **Lauf an der System-Aufgabe, `Run.phase` = `review`.** Wie beim Lernlauf, weil das SDK keine eigene Phase kennt. Anzeigen, die nach `phase` filtern (Review-Statistik), sollten Läufe der System-Aufgabe weiter ausblenden.
3. **Formate werden nur gemerkt.** `format` (`npm-audit`, `composer-audit`, `osv`) ist in A ein Feld ohne Wirkung; die Parser, Befunde und Tickets sind Baustein B. Bis dahin steht nur die gekürzte Rohausgabe im Lauf.
4. **Wiederholung bei Fehlern:** nach 30 Minuten, höchstens dreimal in Folge, danach gilt der Auslöser als abgearbeitet (Audit-Eintrag `automation.failed`/`automation.result`). Entscheidung Abschnitt 6 nennt „ein Wiederholungsversuch zeitbasiert, dann Benachrichtigung“; **die Benachrichtigung fehlt in A** (kein Ereignis dafür im Benachrichtigungs-Modul), sie gehört zu Baustein B/C.
5. **Merge-Auslöser verfällt nach drei Tagen**, damit ein dauerhaft fehlschlagender Befehl nicht ewig nachgeholt wird.
6. **Hinweis `network`** erkennt der Worker nur am Text der Ausgabe (nicht erreichbare Registry, `ENOTFOUND registry.…`). Eine eigene Prüfung gegen `networkAllow` (`net-check`) vor dem Lauf gibt es nicht; Werkzeuge mit anderen Datenbank-Hosts (OSV, Packagist) fallen nur auf, wenn die Meldung einer der bekannten Formen entspricht. Für B zu prüfen: Muster je Format.
7. **Rechte:** Anlegen/Ändern/Löschen/Auslösen verlangt `project.configure` (Annahme 7 der Entscheidung). MCP-Werkzeuge und Chat-Befehle für Automatisierungen gibt es in A nicht; ein späterer Einstieg muss die Routen aus `ROUTE_RIGHTS` verwenden und `tokenMax` beachten.
8. **Ausgabe:** Der Worker meldet bis zu 200 000 Zeichen vom Anfang von stdout (ein JSON-Bericht braucht seinen Anfang); der Server speichert 20 000 Zeichen je Lauf. Parser in B müssen die ungekürzte Ausgabe schon bei `complete` lesen (nicht aus dem gespeicherten Lauf).
9. **Kein Schreibzugriff aufs Repo:** Der Worker pusht in diesem Job nie; der Klon in der Sandbox ist beschreibbar (Werkzeuge wie `composer install`), wird aber mit der Sandbox verworfen.

## Vorschläge für spätere Bausteine

- B: `AutomationType.evaluate` bekommt Zugriff auf Tracker-Erweiterungen (Tickets) über eine zusätzliche Abhängigkeit in `AutomationsDeps`; die Registry-Schnittstelle bleibt.
- C: Web-UI muss `configureAutomations` (neue UI-Aktion, `apps/web/src/lib/types.ts` ist schon ergänzt) und die Texte unter `apps/web/src/messages/<sprache>/` bekommen.
