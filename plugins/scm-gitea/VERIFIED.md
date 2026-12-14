# Verifizierung: plugins/scm-gitea

Stand: 2026-12-13. **Noch nicht manuell/integrativ verifiziert.** Die Umgebung, in der das Plugin entstand, hatte weder Docker noch eine Gitea-Instanz.

## Belegt (ohne Instanz)

- Unit-Tests gegen nachgebaute API-Antworten (msw): alle Methoden, Zusatzmethoden, Fehler 401/403/404/409/422/500, Netzfehler, Weiterleitung (wird nie verfolgt), Paginierung (`next`-Link), Obergrenzen, Kopf-Prüfung beim Merge, Branch-Schutz `quine-wip/`, Token nie in Meldungen.
- `caFile` gegen einen lokalen https-Server mit selbst ausgestelltem Zertifikat (mit Datei gelingt es, ohne bleibt die Prüfung an).
- Laden über den Plugin-Host.

## Offen (Aufgabe des Betreibers, siehe README „Tests“)

- Integrationstest gegen einen echten Gitea-Container (`QUINE_TEST_GITEA`). Besonders prüfen, weil nur aus der API-Beschreibung abgeleitet:
  - Basic-Header aus `gitAuth` mit dem Token als Passwort für Klon und Push.
  - Antwort von `POST /pulls` bei vorhandenem PR (409 oder 422) und `mergeable` bei frisch geöffneten PRs.
  - `POST /pulls/{n}/merge` mit `head_commit_id` und `merge_commit_sha` im PR danach.
  - Form von `/commits/{sha}/status`, `/actions/runs`, `/actions/runs/{id}/jobs`, `/actions/jobs/{id}/logs` und `/actions/runs/{id}/rerun` (je Version unterschiedlich vorhanden).
  - `position` der Zeilen-Kommentare, `/collaborators/{login}/permission`.
- Gitea-Version, gegen die geprüft wurde, hier eintragen. Forgejo: nicht geprüft.
