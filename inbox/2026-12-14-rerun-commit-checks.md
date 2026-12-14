# Vorschlag: `rerunCommitChecks` im SCM-SDK

**Anlass:** Nach einem Auto-Merge startet Quine bei rotem Merge-Commit auf main die fehlgeschlagenen Läufe einmal neu (`merge.rerunOnRed`). `rerunFailedChecks(repoUrl, number)` meint die Läufe des PR-Kopfes, nicht die des Merge-Commits.

**Stand:** `rerunCommitChecks(repoUrl, sha)` ist eine optionale Zusatzmethode der Plugins scm-github und scm-gitea außerhalb des SDK (wie `getBranchHead`); `auto-merge.ts` ruft sie nur auf, wenn sie vorhanden ist. `packages/plugin-sdk/src/index.ts` bleibt unverändert.

**Vorschlag für das SDK** (optional in `ScmProvider`):

```ts
/** Startet die fehlgeschlagenen Läufe zu genau diesem Commit neu. Ohne fehlgeschlagenen Lauf passiert nichts. */
rerunCommitChecks?(repoUrl: string, sha: string): Promise<void>;
```

Fehler wie bei `rerunFailedChecks` (403 ohne Berechtigung, 404/405/501 ohne Instanz-Unterstützung). Das GitLab-Plugin kennt die Methode noch nicht; dort pausiert das Projekt wie bisher.
