# Board „Braucht dich“: CI-Reparaturstand fehlt in der API

Die Leiste soll „CI repariert sich bei #84 selbst (Versuch 1 von 2)“ zeigen. Der Stand liegt nur im Server (`ci-repair.ts`, `ci.json`); `GET /api/tasks` liefert ihn nicht. Die Zeile fehlt deshalb vorerst.

Vorschlag: `TaskView.pullRequest.fix?: { attempt: number; max: number }` aus `CiRepair.exportState` (`max` = `ci.maxFixAttempts`) in `views.ts` ausgeben und in `apps/web/src/lib/types.ts` als optionales Feld aufnehmen; danach ergänzt `needsYou` die Zeile. `packages/plugin-sdk/src/index.ts` bleibt unverändert.
