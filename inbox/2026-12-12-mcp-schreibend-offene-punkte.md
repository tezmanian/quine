# MCP-Zugang, Baustein B (schreibende Werkzeuge): offene Punkte

- **`restart_task` ist `retry`:** Das Werkzeug bildet auf `POST /api/tasks/:id/retry` ab (nur aus `failed`/`cancelled`). `start` (Stufe `suggest`, `approved` → `queued`) ist nicht dabei. Falls beides gemeint war, braucht es ein weiteres Werkzeug oder einen Parameter.
- **Verlauf bei `restart_task`:** `retryTask` kennt keinen Freitext; der Nachweis „über MCP“ steht nur im Audit-Log, nicht an der Aufgabe.
- **Liste nach globaler Rolle:** Ein Schreibwerkzeug erscheint nur mit der globalen (durch das Token begrenzten) Rolle der Route. Ein Mitglied, das nur in einem Projekt Maintainer ist, sieht `approve_plan` und die Einstellungen daher nicht; der Aufruf prüft zusätzlich das Recht im Projekt (403). Alternative: nach `canAnywhere` filtern.
- **Kein Sammel-Werkzeug:** Es gibt kein Archivieren mehrerer Aufgaben auf einmal; die Sammelrouten (`POST /api/tasks/archive`) sind nicht abgebildet.
- **Einstellungen nur aus dem Register:** `set_project_setting` und `reset_project_setting` ändern nur Registerschlüssel je Projekt; Projektfelder (Name, Repository, Automatisierung …) nicht.
- **Rate:** Schreibende Aufrufe teilen sich das Limit je Token (Standard 60 je Minute); ein strengeres Limit ist nicht umgesetzt.
- **Fehler der Eingabe:** Ungültige Eingaben, die schon das MCP-SDK prüft (Typ, Länge), kommen als Text des SDK, nicht als Fehlerobjekt mit Code; `reason` bei `reject_plan` wird im Werkzeug geprüft und ergibt `invalid_request` (400).
