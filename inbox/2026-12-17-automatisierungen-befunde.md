# Automatisierungen, Baustein C: Befunde in der Web-UI

Zu `docs/decisions/0047-automatisierungen.md` (Baustein C). Die Entscheidung bleibt unverändert.

## Offen: Feldformat der Befunde

Die Läufe-API (`GET /api/projects/:id/automations/:aid/runs`) liefert mit Baustein A **keine Befunde**; Parser und Befunde sind Baustein B. Die Web-UI zeigt eine Befund-Tabelle deshalb nur, wenn ein Lauf mit Status `ok` ein Feld `findings` trägt. Typisiert ist es gegen die Tabelle der Entscheidung (Abschnitt 3):

`findings?: { package, version, severity (low|moderate|high|critical), advisoryId, fixedVersion?, path? }[]`

**Zu prüfen, sobald B steht:** Heißt das Feld im Lauf wirklich `findings`, und stimmen Namen und Schweregrade? Sonst `AutomationFindingView` und `AutomationRunView` in `apps/web/src/lib/types.ts` anpassen. Fehlt das Feld, zeigt die UI weder Tabelle noch Zahl; „nicht ausgeführt“ und Fehler werden nie als „0 Befunde“ gezeigt.

## Weitere Annahmen

1. Die Anzeige des Befehls ist der geschwärzte Befehl des Servers; die Web-UI schwärzt nichts selbst.
2. Der Typ ist im Formular fest `audit` (einziger Typ der Registry). Kommt ein Typ dazu, braucht das Formular eine Typ-Auswahl aus einer Liste vom Server (die API liefert sie bisher nicht).
3. Das Zeitlimit lässt sich beim Ändern nicht auf „Standard“ zurücksetzen (das PATCH-Schema kennt kein Löschen des Felds); ein leeres Feld lässt den Wert unverändert.
4. Die Benachrichtigung bei erfolglosen Versuchen (Annahme 4 aus Baustein A) bleibt offen.
