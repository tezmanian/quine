# Prüfungen vor dem Push: offene Punkte

- **Einheit von `checks.timeoutMinutes`:** `SettingUnit` kennt `minutes` nur mit gespeicherten Millisekunden. Der Schlüssel bleibt wie vorgegeben `checks.timeoutMinutes`; gespeichert wird in Minuten mit Einheit `count` (Beschriftung nennt „Minuten“). Alternative: Schlüssel `checks.timeoutMs` mit Einheit `minutes`. Bitte entscheiden.
- **Strukturiertes Ereignis:** `AgentEvent` im Plugin-SDK hat kein Ereignis für das Prüfergebnis. Die Web-UI erkennt Zeilen am Präfix „Prüfung vor dem Push:“ in `message`-Ereignissen (fragil). Vorschlag für das SDK: `{ type: "check_result"; ok: boolean; round: number; maxRounds: number; durationMs: number }`.
- **Gleiche `runId` bei der Nachbesserung:** Der Nachbesserungslauf nutzt `agent.run` mit derselben `runId` wie der erste Lauf (ein Run, ein Job); `adapter.cancel(runId)` trifft damit den jeweils laufenden. Ob alle Agent-Plugins zwei `run`-Aufrufe mit gleicher `runId` nacheinander vertragen, ist nicht geprüft.
- **Dauer eines Jobs:** `agent.timeoutMs` zählt je Agent-Lauf neu; die Prüfung hat ihre eigene Grenze. Ein Job kann damit bis zu (maxRounds + 1) × Agent-Zeitlimit + (maxRounds + 1) × Prüfgrenze dauern. Die Sperre verlängern die Ausgabezeilen und der Herzschlag; ein Prüfbefehl ohne Ausgabe hängt allein am Herzschlag.
- **Zeitgrenze:** Läuft der Befehl in die Zeitgrenze, gilt die Prüfung als rot ohne Nachbesserung.
- **#114:** Stand von `main` konnte hier nicht verglichen werden; Konflikte in `job.ts`/`push.ts` sind beim Zusammenführen möglich.
- **Nicht ausgeführt:** In dieser Sandbox ließen sich keine Abhängigkeiten installieren (npm-Registry 403), daher liefen weder `pnpm typecheck` noch `pnpm test`; die CI muss beides prüfen.
