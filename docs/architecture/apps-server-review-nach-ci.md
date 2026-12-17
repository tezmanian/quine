# apps/server: Review erst nach fertiger CI (`review.waitForCi`)

Verhalten: [docs/spec/review-nach-ci.md](../spec/review-nach-ci.md).

## Fluss

1. `CiRepair.evaluate` (`ci-repair.ts`) meldet nach jeder `getChecks`-Abfrage den Stand des Kopfes an den Review-Agenten: `ReviewAgent.noteCi(taskId, headSha, repoId, state, red)` mit `state` = `none` (keine Checks), `running` (mindestens ein Check nicht `completed`) oder `done` (`red` = Namen der roten Jobs, entschärft). Die Meldung steht vor allen frühen Rückkehrstellen und ändert nichts an `reportHead`, Reparatur und Auto-Merge. Der Stand liegt nur im Speicher (`ReviewAgent.ciSeen`, je Aufgabe und Repo der jüngste Kopf).
2. `ReviewAgent.notePush` und `noteForeignHead` setzen mit `pending` den Zeitpunkt `pendingAt` in `review-agent.json` (optionales Feld; fehlt es, ist der Commit nicht gesperrt).
3. `ReviewAgent.reviewCommit(task)` ersetzt im Scheduler `pendingCommit`: Bei `off` liefert es den vorgemerkten Commit unverändert; sonst prüft es nur Speicher und Datei (kein Netzwerk in der Transaktion) die Köpfe (bei einer PR-Gruppe alle aus `membersOf`) und liefert `undefined`, solange der Commit gesperrt ist. Bei `green` fragt es `CiRepair.repairExpected(task, headSha, repoId)`, ob für den roten Kopf noch eine Reparatur kommt.
4. Der Scheduler (`ReviewSource.reviewCommit?`, Fallback `pendingCommit`) überspringt die Aufgabe ohne Job, solange der Commit gesperrt ist.
5. Löst die Obergrenze die Sperre, merkt sich der Review-Agent den Commit (`takeNotFinished`); `WorkerService.claim` setzt dann `review.ci.notFinished = true` (auch ohne CI-Ergebnis, dann mit leerer Jobliste). Der Worker (`ciSection` in `prompts.ts`) verlangt dafür den Vermerk „CI not finished“; ohne das Feld bleibt der Prompt unverändert.

Keine neue Route, keine Änderung am Plugin-SDK; neuer gespeicherter Zustand nur `pendingAt`.
