# Projektansicht und Register der Einstellungen (Entscheidung 0021, Baustein A): offene Punkte

Keine Blocker; Annahmen, die der Betreiber bestätigen oder ändern kann:

1. **`PATCH /api/projects/:id/settings` ist flach:** Registerschlüssel und Projektfelder (`name`, `automation`, `intakeLabel`, `trackerPlugin`, `maxParallelRuns`) stehen im selben Objekt. Ein Registerschlüssel darf also nie so heißen wie ein Projektfeld (heute kein Konflikt: Schlüssel haben einen Punkt).
2. **Zwei Speicher, kein echtes „alles oder nichts“ bei Ein-/Ausgabefehlern:** Beide Teile werden vor dem Schreiben vollständig geprüft. Schreibt der Server danach die Projektfelder (Datenbank) und scheitert das Schreiben von `settings.json` (Platte voll, Rechte), bleiben die Projektfelder geändert. Ein gemeinsamer Schreibvorgang über beide Speicher wäre nur mit einer Transaktion über Datenbank und Datei möglich; das ist hier nicht vorgesehen.
3. **Worker-Wert im Vorrang:** Nur `worker.concurrency` und `agent.timeoutMs` meldet der Worker (`POST /worker/settings`, Vertrag unverändert). Für neue Einstellungen gilt daher UI-Wert > Standard, bis der Worker sie meldet.
4. **Rolle:** Die Einstellungen eines Projekts verlangen wie bisher `admin` (`PATCH`), Ansehen `viewer`. Die Web-UI nutzt dafür die Aktion `manageProjects`.
5. **Playwright-Smoke-Tests** wurden nicht ausgeführt (kein Browser in der Sandbox). Die Quelltexte in `apps/web/e2e` verweisen weder auf das alte Bearbeiten-Formular noch auf Projektwerte unter `/settings`.
