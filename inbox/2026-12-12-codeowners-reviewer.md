# Vorschlag: Reviewer-Anfrage im SCM-Plugin (CODEOWNERS, `owners.mode = route`)

## Problem

`ScmProvider` kennt keine Reviewer-Anfrage. `packages/plugin-sdk/src/index.ts` darf ich nicht ändern; deshalb schreibt Quine bei
`owners.mode = route` einen Kommentar mit @-Erwähnung der Zuständigen (höchstens 5, nur Logins mit zugeordnetem Quine-Benutzer).
GitHub benachrichtigt so, aber die Zuständigen stehen nicht als „angeforderte Reviewer“ am Pull Request.

## Vorschlag für das SDK

```ts
interface ScmProvider {
  /** Fordert Reviewer an (GitHub: POST /repos/{owner}/{repo}/pulls/{number}/requested_reviewers); optional */
  requestReviewers?(repoUrl: string, number: number, reviewers: { users?: string[]; teams?: string[] }): Promise<void>;
}
```

- Optional: Plugins ohne die Methode behalten den Kommentar als Rückfall.
- Quine ruft sie nur für Logins mit zugeordnetem Quine-Benutzer und Recht auf; Teams erst, wenn es eine Zuordnung dafür gibt.
- Fehler (z. B. der Autor des PR ist selbst Zuständiger, GitHub lehnt das ab) dürfen den Ablauf nicht stören.
