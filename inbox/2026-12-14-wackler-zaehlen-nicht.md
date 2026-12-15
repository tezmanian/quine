# Fehlschläge durch bekannte Wackler nicht gegen fix.maxRuns zählen

Offener Punkt aus „Nachbesserungsversuche nicht für reine Konfliktläufe verbrauchen“ (Vorschlag 4), bewusst nicht umgesetzt.

**Wunsch:** Scheitert eine CI-Reparatur, weil sich nichts ändern ließ, und ist der Fehler ein bekannter Wackler (`list_flaky_tests`), soll sie nicht zählen.

**Stand:** `CiRepair.afterNoChange` (`apps/server/src/ci-repair.ts`) nimmt den Versuch bei „nichts zu ändern“ schon zurück (`fixAttempts`, `fixRuns`, jetzt auch `runsByKind.ci`) und startet die CI einmal neu. Wird sie grün, erfasst `evaluate` den Wackler. Nicht abgedeckt: Der Agent ändert etwas (oder scheitert), obwohl der Fehler ein bekannter Wackler ist.

**Warum offen:** Das Wissen steckt im Worker-Tool `list_flaky_tests` und in `flaky.json` (`FlakyTests`); zum Server-Zähler gibt es keine Verdrahtung. Nötig wäre ein Ergebnisfeld des Workers (z. B. `flaky: true` in `fixOutcome`) oder ein Abgleich der Namen der roten Läufe (`failedNames` im Merker des Kopfs) mit `FlakyTests` beim Abschluss, dann `refundRun` für Art `ci`. Das ist ein eigener Baustein mit Schnittstellenänderung (Worker-API) und Tests.

**Fundstellen:** `ci-repair.ts` (`afterNoChange`, `discardFix`, `refundRun`), `flaky-tests.ts`, `worker-service.ts` (`complete`, after-Hook).
