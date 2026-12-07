# Ticket-Annahme: offene Punkte

Stand: 2026-12-07. Zum PR „server: Ticket-Annahme aus GitHub Issues“.

1. **Tracker-Projekt für andere Ticketsysteme.** `Project` hat kein Feld für das Projekt im Ticketsystem. Der Server leitet `owner/name` aus `repoUrl` ab (`trackerProjectFromRepoUrl`, Form `https://<host>/<owner>/<name>[.git]`). Das passt für GitHub Issues, nicht für Jira, Linear oder GitLab. Vorschlag für ein Interface-Update (`packages/plugin-sdk` darf ich nicht ändern): `Project.trackerProject?: string` (z. B. `owner/name`, Jira-Schlüssel, Linear-Team). Bis dahin: nur GitHub.
2. **Entscheidung 0015.** Es gibt keine neue Datei in `docs/decisions` (die Nummer ist vergeben, Entscheidungen schreibt der Betreiber). Zu entscheiden wären: Ableitung `owner/name` aus `repoUrl`, die Rückmeldungs-Warteschlange in `intake.json`, Plan-Freigabe für Tracker-Aufgaben auch im Autopilot (steht in SPEC.md und ARCHITECTURE.md).
3. **Standard-Label.** `intakeLabel` ist jetzt `quine` (vorher `factory`; der Kommentar an `Project.intakeLabel` im SDK nennt noch „factory“). Bestehende Projekte behalten ihren Wert. Das GitHub-Plugin setzt Labels `quine:<status>`; `quine` ist davon verschieden und kollidiert nicht.
4. **Abgleich nach Absturz.** Stürzt der Server zwischen Commit und Eintrag in die Warteschlange ab, geht die eine Statusmeldung verloren. Ein Abgleich des aktuellen Status bei jedem Durchlauf ist nicht Teil dieses PR.
5. **Last.** Jede Rückmeldung (Kommentar, Label) verschiebt `updatedAt` des Issues; es kommt bei der nächsten Abfrage erneut und wird über die `externalId` verworfen. Bei vielen Issues könnte das Plugin später nach Label-Präfix `quine:` filtern oder Webhooks (`parseWebhook`) nutzen.
6. **Mehrere Server-Prozesse** auf einem Datenordner sind für `intake.json` nicht abgesichert; die Duplikatprüfung läuft in der Datenbank-Transaktion, die Datei kann sich aber überschreiben.
