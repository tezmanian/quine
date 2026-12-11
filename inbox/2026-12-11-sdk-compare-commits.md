# Vorschlag: `compareCommits` im SCM-Plugin-SDK

Für den Review-Agenten bei fremden Pushes (reine Merges von main ohne Änderung am PR brauchen kein Review) fehlt im SDK ein Vergleich zweier Commits.

```ts
/** Geänderte Dateien zwischen zwei Commits (Pfade, höchstens die ersten 3000). */
compareCommits?(repoUrl: string, base: string, head: string): Promise<string[]>;
```

GitHub: `repos.compareCommitsWithBasehead` (`base...head`), `files[].filename`.

Bis dahin liest `ci-repair.ts` die Methode per Duck-Typing (`WithCompare`); fehlt sie, gilt für jeden fremden Kopf ein normales Review (Diff gegen die Basis). `packages/plugin-sdk/src/index.ts` bleibt unverändert.
