# Freigabe im Ticket, Teil B: offene Punkte

Stand: 2026-12-07.

1. **Plan hat kein `createdAt`.** Das SDK darf nicht erweitert werden. Als Zeitpunkt gilt der Zeitpunkt, zu dem der Server den Plan-Kommentar erfolgreich gesendet hat (`planCommentAt` in `intake.json`), nicht der Zeitstempel von GitHub (Uhrenabweichung zwischen Server und GitHub von mehreren Sekunden kann ein Label direkt nach dem Kommentar verwerfen oder eines kurz davor zulassen). Scheitert der Kommentar oder kommt er verzögert, wird bis dahin nicht per Label entschieden. Älteren Plänen fehlt der Wert: Freigabe dort nur in der Web-UI. Vorschlag: `Plan.createdAt` im SDK ergänzen.
2. **`approvers` liest der Server aus der geladenen Konfiguration des Plugins** (`TrackerRegistry.configOf`), weil `TrackerProvider` kein Feld dafür hat. Das koppelt Server und Plugin-Konfiguration; ein Feld am Interface wäre sauberer.
3. **GitHub `issues.listEvents` kennt kein `since`.** Es werden alle Seiten geladen und lokal gefiltert; bei sehr langen Tickets (viele Ereignisse) sind das viele Aufrufe je Durchlauf. Es gibt kein Seitenlimit, nur das Zeitlimit von 30 s. Außerdem kann die Ereignis-API einem gesetzten Label kurz hinterherhinken: Dann bleibt das Label stehen und der Durchlauf wird wiederholt (als `server.error` gemeldet).
4. **Zeitlimit und `octokit.paginate`:** `paginate` gibt `request.signal` nicht an die Folgeseiten weiter; das Zeitlimit hing dadurch auch bei `listIssues` nur an der ersten Seite. Jetzt hängt das Signal am Client (Änderung im GitHub-Plugin, mit Test).
5. **Der Hinweis „Start nötig“ entfällt**, wenn die Aufgabe beim Verarbeiten des Ereignisses `approved` schon weiter ist (Freigabe per Label in `suggest`). Das ist ein Zeitfenster, kein Zwang: Im Rennen kann er trotzdem erscheinen.
6. **Markierung beim PR-Link** ist umgesetzt (`<!-- quine:pr -->`), aber ohne `task=`, weil `link()` die Aufgabe nicht kennt.
7. **Sicherheitsgrenze bleibt:** Quine schreibt mit dem Konto des Betreibers. Ohne `approvers` darf jeder mit Triage-Recht freigeben. Ein eigenes Bot-Konto oder eine GitHub App ist eine spätere Entscheidung.
8. **Sandbox:** In dieser Umgebung brauchte die erste Testdatei je Lauf mehr als die 5 s von vitest (kalter Start); mit `--testTimeout=30000` laufen alle Tests von `@quine/server` (intake, ticket-comment) grün.
