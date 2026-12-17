# Review erst nach fertiger CI (`review.waitForCi`)

Das Review läuft sonst meist, bevor die CI des Kopfes fertig ist („Tests nicht geprüft, CI läuft noch“). Ist die CI danach rot, ändert der CI-Fix den Code, und es folgt ein weiteres Review. Optional wartet das Review deshalb auf die CI. Die Einstellung gilt je Projekt und nur bei `review.agent` ≠ `off`.

## Modi (`review.waitForCi`)

- `off` (Standard): Verhalten unverändert. Das Review startet, sobald der Commit vorgemerkt ist.
- `done`: Das Review startet, sobald alle Checks des Kopfes abgeschlossen sind, auch bei roter CI. Der Reviewer bekommt das CI-Ergebnis je Job (grün/rot).
- `green`: Wie `done`, aber bei roter CI startet kein Review. Zuerst läuft die CI-Reparatur; ihr Push ersetzt den vorgemerkten Commit, das Review kommt erst für den neuen Kopf, sobald dessen CI grün ist.

## Wann die Sperre endet

Ein vorgemerkter Commit ist gesperrt, bis eine der Bedingungen gilt:

1. Die CI des Kopfes ist fertig (`done`) bzw. fertig und nicht rot (`green`).
2. Der Kopf hat keine Checks (fremde oder fehlende CI, Konflikt im PR). Dann wartet das Review nur eine feste Schonfrist von 2 Minuten nach der Vormerkung, damit der Hoster die Checks anlegen kann. `ci.noChecksWaitMinutes` wird hier nicht benutzt.
3. Bei `green` ist der Kopf rot, aber es kommt keine Reparatur mehr: `ci.maxFixAttempts` = 0, Versuche oder `fix.maxRuns` ausgeschöpft, der Kopf ist kommentiert oder fremd/wackelnd (`rerun-foreign`), der Reparaturlauf blieb ohne Änderung, oder die Aufgabe ist nicht mehr in der Prüfung.
4. Die Obergrenze `review.waitForCiMinutes` (Standard 30, 1 bis 240) seit der Vormerkung ist erreicht. Sie löst jede Sperre. War die CI dann nicht fertig (bzw. bei `green` nicht grün), steht im Job `review.ci.notFinished`; der Reviewer-Prompt verlangt den Vermerk „CI not finished“ in der Notiz des Punkts `claims` der Prüfliste. Der Vermerk ist ein Hinweis an den Reviewer, kein Feld im Ergebnis.

Ältere Zustände ohne Zeitpunkt der Vormerkung (`pendingAt`) sind nicht gesperrt.

## Gruppen-PR

Bei einer PR-Gruppe gilt die Sperre für alle Mitglieder: Das Review startet erst, wenn die Köpfe aller Repos fertig (`done`) bzw. nicht rot (`green`) sind. Ein Mitglied ohne Checks wartet nach der Schonfrist nicht, ein rotes Mitglied sperrt bei `green`. Die Obergrenze gilt für die ganze Gruppe. Die CI-Reparatur wertet und repariert jedes offene Mitglied mit Repo; ein rotes Mitglied sperrt bei `green` also nur, bis seine Reparatur einen neuen Kopf pusht oder keine Reparatur mehr geplant ist. Für ein Mitglied ohne gemeldeten Stand gilt die Schonfrist ab dem späteren von Vormerkung und Prozessstart, danach „keine Checks“.

## Neustart

Der CI-Stand je Kopf liegt nur im Speicher. Nach einem Neustart des Servers ist der Stand unbekannt; die Schonfrist von 2 Minuten beginnt dann neu ab Prozessstart (nicht ab der Vormerkung), damit die nächste Abfrage den Stand melden kann. Die Obergrenze rechnet weiter ab der Vormerkung.

## Messung

Die Wirkung (Reviews, die vor dem CI-Ende liefen, und davon die durch einen CI-Fix überholten) ist im PR-Text beschrieben; Vorschlag für eine dauerhafte Kennzahl: `inbox/2026-12-17-review-wait-for-ci-messung.md`.
