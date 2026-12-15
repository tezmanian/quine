# Vorschlag: `getCheckAnnotations` im SCM-SDK

**Anlass:** Die Wackler-Liste (`flaky.json`) soll den einzelnen fehlgeschlagenen Test nennen, nicht nur den Namen des Laufs (`check`, `e2e`). vitest und Playwright schreiben `::error title=…`; der Titel steht in den Annotations des Check-Runs. `CheckRun` im SDK hat nur `id`, `name`, `status`, `conclusion`, `url`.

**Stand:** `getCheckAnnotations(repoUrl, checkId)` ist eine optionale Zusatzmethode des Plugins scm-github außerhalb des SDK (wie `getBranchHead`, `rerunCommitChecks`). Der Server ruft sie nur auf, wenn sie vorhanden ist; sonst, bei Fehlern (403 bei fein granulierten Tokens ohne Recht „Checks“, 404) und ohne Annotation mit Titel zählt wie bisher der Name des Laufs. `packages/plugin-sdk/src/index.ts` bleibt unverändert.

**Vorschlag für das SDK** (optional in `ScmProvider`):

```ts
/** Fehler-Annotations eines Laufs (Titel nennt bei vitest/Playwright den Test). Texte sind von Zugangsdaten bereinigt. */
getCheckAnnotations?(repoUrl: string, checkId: string): Promise<{ title?: string; message: string; path?: string; level: string }[]>;
```

Gitea und GitLab kennen die Methode noch nicht; dort bleibt es beim Namen des Laufs.

**Titelformate (Nachtrag):** vitest (Reporter `github-actions`, in der CI automatisch) schreibt `datei > Suite > Test`; Playwright braucht in der CI den Reporter `github` (gesetzt in `apps/web/playwright.config.ts`, nur bei `GITHUB_ACTIONS=true`) und schreibt `datei:zeile:spalte › Test`, ggf. mit `[Projekt] › ` davor. Der Server akzeptiert beide Trenner, nur mit Dateiendung im Titel.
