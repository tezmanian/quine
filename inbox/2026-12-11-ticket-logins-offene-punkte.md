# Ticket-Logins an Benutzer binden: offene Punkte (Entscheidung 0038, Baustein C)

Zur Bestätigung durch einen Menschen:

1. **Pause und Neustart per Label** (`quine:pause`, `quine:neustart`) standen nicht im Auftrag. Damit gesperrte Benutzer wirklich nichts dürfen, gilt für Logins mit Konto das Recht `task.manage` (wie Pause/Retry in der Web-UI), ohne Konto weiter `approvers`. Falls gewollt anders: `Intake.restartByLabel` und `Intake.pauseByLabel`.
2. **PR-Review-Aufträge** (`review-feedback.ts`, Änderungswünsche und `/quine`-Kommentare im PR) sind bewusst unverändert und prüfen weiter `approvers`. Soll dort ebenfalls das Konto zählen (welches Recht?), braucht es einen eigenen Baustein.
3. **Umbenannte GitHub-Konten:** Die gespeicherte Identität trägt den Login vom letzten Anmelden. Wird ein Konto umbenannt und der alte Login neu vergeben, kann der alte Login bis zur nächsten Anmeldung dem falschen Benutzer zugeordnet werden. Abgemildert: Mehrdeutigkeit (mehrere Benutzer, gleicher Login) gilt als gesperrt. Besser wäre die GitHub-Benutzer-ID (`subject`) aus den Ticket-Ereignissen, die das Tracker-Plugin heute nicht liefert (SDK-Änderung nötig).
4. **Zwischenspeicher:** Je Ereignis läuft ein `identities.list({ provider })`; bei vielen Identitäten ggf. cachen.
5. **Abbildung Tracker → Anbieter** steht in `TICKET_PROVIDERS` (`ticket-identity.ts`); andere Tracker-Plugins haben keine Kontenbindung.
6. Die Tests der Ticket-Logins mit Konto liegen in `apps/server/test/ticket-accounts.test.ts` (Freigabe, Annahme, Pause, Neustart) und `clarifications.test.ts` (Antworten), nicht in `intake.test.ts`, das schon sehr groß ist.
