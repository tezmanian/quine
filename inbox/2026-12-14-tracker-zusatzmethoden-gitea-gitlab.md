# Tracker-Zusatzmethoden Gitea und GitLab: offene Punkte (Baustein D)

Umgesetzt: `capabilities`, `createIssue`, `addBlocker`, `getMilestone` (Gitea und GitLab), dazu bei GitLab `listIssueTypes`, `getIssueType`, `setIssueType`. Nur gegen nachgebaute Antworten geprüft.

Bewusst nicht umgesetzt, `capabilities()` meldet `false`:

- **GitLab Sub-Issues und nativer Status:** gibt es nur über GraphQL (Work Items) bzw. in Premium/Ultimate. Ein eigener Baustein, falls gewünscht.
- **Gitea Issue Types, Status, Sub-Issues:** nicht vorhanden. Projekttafeln (Projects) haben keine stabile REST-API; Status über Spalten wäre ein eigener Baustein.

Zu klären / zu prüfen an einer echten Instanz:

- GitLab Free: genaue Antwort von `POST /issues/{iid}/links` mit `link_type=is_blocked_by` (Code oder `relates_to` in der Antwort). Bleibt ein `relates_to`-Link stehen, wäre ein Löschen über `issue_link_id` nachzurüsten.
- Gitea/Forgejo: Abhängigkeiten pro Repo abschaltbar; die Erkennung per 404/405/501 gilt für Forgejo nur ohne Gewähr. Ein 404 kann auch ein fehlendes Ticket meinen, deshalb wird der Blocker vor dem Rückfall gelesen.
- Der Rückfall ändert den Ticket-Text (Lesen, anhängen, schreiben); gleichzeitige Bearbeitung durch Menschen kann überschrieben werden.
