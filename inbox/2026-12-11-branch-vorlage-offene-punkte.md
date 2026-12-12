# Branch-Vorlage: offene Punkte

- `ticket.key` und `kind` sind in der Vorlage immer gesetzt, aber leer: Das SDK (`Task`) kennt weder einen Tracker-Schlüssel noch eine Art (feature/fix). Sollen sie Werte bekommen, braucht es ein Feld im SDK (Vorschlag hier, nicht geändert) oder eine Ableitung aus Labels des Trackers. Bei strikten Variablen wären sie sonst Fehler.
- `project.slug` wird aus dem Projektnamen abgeleitet (das SDK-`Project` hat keinen Slug).
- Kollisionsprüfung nur gegen Namen, die Quine selbst vergeben hat. Ein fremder Branch gleichen Namens im Repo wird nicht erkannt (der Push ohne Force scheitert dann). Optional später über das SCM-Plugin prüfen.
- Rolling-Update: Ein alter Worker meldet `quine/<id>`; das passt nur bei der Standard-Vorlage. Server und Worker gemeinsam aktualisieren, bevor jemand die Vorlage ändert.
- Geht `branch-names.json` verloren, behalten Aufgaben mit PR `quine/<task-id>`; Aufgaben ohne PR bekommen den Namen neu aus der dann gültigen Vorlage.
