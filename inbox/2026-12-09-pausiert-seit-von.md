# Offener Punkt: „Pausiert seit … von …“

Die Einstellungen (`settings.json`, `SettingsService`) speichern nur den Wert, weder Änderungszeit noch Urheber. Der Hinweis auf der Projektseite sagt deshalb nur „Pausiert: …“ ohne „seit“ und „von“.

Vorschlag (braucht Entscheidung, da Schema- und API-Erweiterung): in `settings.json` je Projektwert `{ value, at, by }` oder eine eigene Liste `meta` speichern und in `GET /api/projects/:id/settings` additiv als `changedAt`/`changedBy` je Eintrag ausliefern. Alternativ ein Ereignis `project.paused` im Verlauf. Soll das ein eigener Baustein werden?

**Stand 10.12.:** Für einzelne Aufgaben ist „pausiert seit … von …“ gelöst (`TaskPauseStore`, `TaskView.paused { at, by }`). Für Projekte (`project.paused`) bleibt die Frage offen.
