# PR-Branch bewegt sich / Merge bei failed: offene Punkte

Zu „Lauf verwerfen statt scheitern“ und „Merge auch bei failed erkennen“ (umgesetzt in `worker/push.ts`, `worker/job.ts`, `server/worker-service.ts`, `server/conflicts.ts`, `server/pull-requests.ts`, `core/workflow.ts`).

1. **`rejected` und `waiting-for-info` werden im PR-Abgleich weiter nicht abgefragt** (Antwort auf `inbox/2026-12-08-pr-abgleich-zustaende.md`, Punkt 2). Nur `failed` kam dazu. Begründung: Dort gibt es meist keinen PR; jede zusätzliche Aufgabe kostet Hoster-Aufrufe je Runde. Bitte entscheiden, ob `rejected` (mit früherem PR) auch `merged` erkennen soll.
2. **Zähler bei verworfenem Lauf:** Ein verworfener Lauf (`branch-moved`) erhöht `fix.maxRuns` nicht zusätzlich, bringt den Zähler aber auch nicht zurück; der Versuch, der ihn ausgelöst hat, zählt bereits. Der Kopf-Commit wird nicht als `commented` markiert, der Auslöser für CI/Konflikte läuft auf dem neuen Kopf normal. Bei Aufträgen per `/quine` sind die Aufträge dieses Laufs verbraucht; der Kommentar im PR bittet, sie bei Bedarf neu zu stellen.
3. **Erkennung der Ablehnung** hängt an der Textausgabe von Git (`[rejected] (fetch first|non-fast-forward|stale info)`, `LC_ALL=C`). Eine Gegenprüfung über den Kopf des Remote-Branches gibt es nicht (der Agent kann den Verlauf nicht verbiegen: `verifyNewCommits` prüft vorher, dass `startSha` Vorfahr von `HEAD` ist). Bei Bedarf nachrüsten.
4. **Ausrollen:** Worker und Server gemeinsam (neue `fixOutcome`-Art).
