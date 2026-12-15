# Verifizierung: plugins/tracker-gitlab-issues

Stand: 2026-12-14. **Noch nicht manuell gegen eine echte GitLab-Instanz verifiziert.** Die Umgebung, in der das Plugin entstand, hatte keine Instanz und kein Netz.

## Belegt (ohne Instanz)

- Unit-Tests gegen nachgebaute API-Antworten (msw): alle Methoden, Fehler 401/403/404/409/422, Netzfehler, Weiterleitung (wird nie verfolgt), Paginierung (`x-next-page`), Obergrenze der `Blocked by:`-Nummern, Token nie in Meldungen, `baseUrl` mit Pfad, verschachtelte Gruppen, Request-Body von `setStatus`.
- `caFile` gegen einen lokalen https-Server mit selbst ausgestelltem Zertifikat.
- Laden über den Plugin-Host.

## Offen (Aufgabe des Betreibers)

Nur aus der API-Beschreibung abgeleitet, vor dem Einsatz an einem Test-Projekt prüfen:

- `GET /issues/{iid}/links` in Free: Antwortcode (403/404) und ob `link_type` fehlt oder die Liste leer ist; in Premium: `link_type: is_blocked_by`, `references.full` und `web_url` bei Links in andere Projekte und Untergruppen.
- `PUT /issues/{iid}` mit `add_labels`, `remove_labels` und `state_event: close`: Label wird bei Bedarf angelegt (Rechte des Tokens), Wirkung bei bereits gesetzten oder fehlenden Labels.
- `GET /issues/{iid}/resource_label_events`: Verhalten bei gelöschten Labels (`label: null`), Reihenfolge, Akteur bei Labels über Quick Actions.
- `issue_type=issue` bei älteren Versionen; `updated_after` und `labels` (Mehrfach-Labels mit Komma).
- `GET /issues/{iid}/notes?sort=asc&order_by=created_at`: System-Notizen (`system: true`) werden ausgelassen.
- Rolle Reporter ausreichend für Labels und Schließen? (Developer ist sicher.)
- GitLab-Version, gegen die geprüft wurde, hier eintragen.

## Zusatzmethoden (#385, Baustein D) — nur gegen nachgebaute Antworten geprüft

- `POST /issues/{iid}/links` in Free: Antwortcode (403/404/400) oder Link-Typ `relates_to` in der Antwort; beides führt zum Rückfall auf die Zeile `Blocked by:`. Prüfen, ob ein dabei angelegter `relates_to`-Link stört.
- `POST /issues` mit `milestone_id`, `labels` (Komma) und `issue_type`; `PUT` mit `issue_type` (Versionen vor 13.2 kennen es nicht).
