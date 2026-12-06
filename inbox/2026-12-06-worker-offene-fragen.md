# Worker (Runde 6): Annahmen und offene Fragen

1. **Ein Worker je Docker-Rechner.** Die Bereinigung beim Start entfernt *alle* verwalteten Sandboxes (`list()`), auch die eines zweiten Workers auf demselben Rechner. Abschaltbar mit `QUINE_CLEANUP_ORPHANS=0`. Soll `list()` später nach Worker-ID filtern können (SDK-Änderung)?
2. **Plan über Datei.** `AgentEvent` kennt kein Plan-Ereignis; der Agent schreibt den Plan nach `/workspace/.quine/plan.json`, der Worker liest ihn. Prompts sind deutsch und im Worker festgelegt. Besser: ein eigenes Ereignis oder Ergebnisfeld im SDK?
3. **Agent committet nicht.** Der Prompt verbietet commit und push; Push folgt in Runde 7 auf dem Host. Der Branch heißt `quine/<taskId>`.
4. **`detect()`-Bedeutung** ändert sich: `installed` heißt jetzt „Secret gesetzt“, die Version ist die konfigurierte `imageVersion`. Die echte Prüfung macht der Worker beim Start.
5. **`localRepoRoots`** neu im Sandbox-Plugin (nur Pfade unter diesen Ordnern dürfen lokal geklont werden), damit der Worker sein Prüf-Repo klonen kann, ohne `allowLocalRepos` zu öffnen.
6. **Doppelte `file_change`:** Der Agent meldet Dateien selbst, der Worker meldet sie nach `git status` erneut. Server/UI sollten Duplikate zusammenfassen. Das `done` des Agenten wird vor diesen Ereignissen weitergegeben.
7. **401/403 beim Abholen ist fatal** (Worker beendet sich); Herzschlag-Abstand 40 % der Sperrdauer (geschätzt aus `lockedUntil`).
8. **Ein Build ohne Änderungen** gilt als erfolgreich.
9. Worker-Plugin-Konfiguration liegt in `<dataDir>/worker-plugins.json`; das Format ist neu und nicht in `SPEC.md` beschrieben.
