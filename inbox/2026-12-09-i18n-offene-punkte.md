# Mehrsprachige Web-UI: offene Punkte

Alle festen Texte der Web-UI, die Einstellungen (`settings.<id>.*`) und die Fehlercodes mit festem Text sind übersetzt (Rückfall: Text des Servers).

## Ausnahmen (bewusst deutsch)

- Texte, die der Server in Ereignisse und Verläufe schreibt, Worker-Meldungen und `server.error`.
- Warnungstexte im Transfer-Bericht (Titel übersetzt).
- Präfix „Prüfung vor dem Push“ in `checks-log` (Worker-Text).
- Uhrzeit im Live-Log bleibt `HH:MM:SS`, damit sie zum Server-Log passt.

## Fragen

1. **Fehlercodes mit Angaben:** Viele Codes (`plan_already_decided`, `unknown_tracker_plugin`, `invalid_settings`, …) tragen Namen/IDs in der deutschen Meldung und fallen auf den Servertext zurück. Für Platzhalter bräuchte die API `error.params` (z. B. `{ "plugin": "x" }`). Soll das ein eigener Baustein werden?
2. **Texte, die der Server in Aufgaben/Ereignisse schreibt:** Lösung wäre ein Ereignis mit Schlüssel und Parametern statt Text (API-/SDK-Änderung, braucht Entscheidung).
3. **Rollennamen:** `viewer`/`member`/`admin` sind in der Anzeige übersetzt; in API/Datenbank bleiben es Kennungen. Soll das so bleiben?
