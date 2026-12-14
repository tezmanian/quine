# Verifizierung: plugins/scm-gitlab

Stand: 2026-12-14. **Noch nicht manuell gegen eine echte GitLab-Instanz verifiziert.** Die Umgebung, in der das Plugin entstand, hatte keine Instanz und kein Netz.

## Belegt (ohne Instanz)

- Unit-Tests gegen nachgebaute API-Antworten (msw): alle Methoden, Zusatzmethoden, Fehler 401/403/404/409/422/500, Netzfehler, Weiterleitung (wird nie verfolgt), Paginierung (`x-next-page`), Obergrenzen, Kopf-Prüfung beim Merge, Branch-Schutz `quine-wip/`, Token nie in Meldungen, `baseUrl` mit Pfad, verschachtelte Gruppen.
- `caFile` gegen einen lokalen https-Server mit selbst ausgestelltem Zertifikat.
- Laden über den Plugin-Host.

## Offen (Aufgabe des Betreibers)

Nur aus der API-Beschreibung abgeleitet, vor dem Einsatz an einem Test-Projekt prüfen:

- Basic-Header aus `gitAuth` (Benutzer `oauth2`, Token als Passwort) für Klon und Push.
- Antwort von `POST /merge_requests` bei vorhandenem MR (409 oder 422).
- `detailed_merge_status` und `has_conflicts` bei frisch geöffneten MRs und bei Konflikten.
- `PUT /merge_requests/{iid}/merge` mit `sha` und `squash`: Feld mit dem Commit in der Antwort (`merge_commit_sha` bzw. `squash_commit_sha`), Verhalten bei den Merge-Methoden „Merge-Commit“, „Merge-Commit mit Semi-linearem Verlauf“ und „Fast-Forward“.
- `/pipelines?sha=` (Quellen und Refs bei Merge-Request-Pipelines), `/pipelines/{id}/jobs`, `/jobs/{id}/trace`, `/pipelines/{id}/retry`.
- `/members/all/{id}` mit einem Projekt-Token (Rechte für die Mitglieder-API) und Rolle der Konten bei Gruppen-Vererbung.
- Reihenfolge der Commits in `/repository/compare`.
- GitLab-Version, gegen die geprüft wurde, hier eintragen.
