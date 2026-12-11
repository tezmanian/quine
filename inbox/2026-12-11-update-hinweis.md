# Hinweis auf neue Version: offene Fragen

## Quine-Repo: Konfiguration oder aus dem Projekt?

Umgesetzt: neue Umgebungsvariablen `QUINE_REPO_URL` (https-Adresse des Quine-Repos) und `QUINE_REPO_SCM` (Standard `github`, Kurzname für `@quine/plugin-scm-github`). Ohne `QUINE_REPO_URL` gibt es keinen Hinweis und keinen Fehler. Das Image kennt sein Repo nicht (die `.git` wird gelöscht). Alternative: das Projekt der Selbstreplikation (Projekt, dessen `repoUrl` das Quine-Repo ist) als Quelle nehmen, z. B. über eine Projekt-Einstellung. Bitte entscheiden, ob die Umgebungsvariable genügt.

## Format der PR-Hinweise

Umgesetzt: Abschnitt `## Deploy` bzw. `## Hinweise zum Deploy` im PR-Text, Aufzählungspunkte (`-`, `*`, `+`); Art per Schlagwort (`QUINE_*`/Umgebungsvariable, „Worker neu starten“/restart worker, Migration, sonst „Hinweis“); höchstens 10 Punkte je PR, 200 Zeichen. Es gibt keinen Rückfall auf `QUINE_*` im Abschnitt „Änderungen“. Die PR-Vorlage und `AGENTS.md` (Abschnitt „Pull Request“) nennen die Konvention noch nicht; sie sollte dort ergänzt werden (nicht Teil dieser Aufgabe).

## `docs/decisions`

Es wurde bewusst kein Eintrag in `docs/decisions` geschrieben (nur auf Anweisung). Falls gewünscht: Entscheidung zu „Hinweis auf neue Version“ (Zusatzmethode `compareToBase` außerhalb des SDK, Konvention `## Deploy`).

## SDK

Der Vergleich ist wie `commitsBehindBase` eine Zusatzmethode des GitHub-Plugins außerhalb des SDK (`packages/plugin-sdk/src/index.ts` unverändert). Vorschlag für das SDK:

```ts
compareToBase?(repoUrl: string, sha: string, base: string): Promise<{ status: "ahead" | "behind" | "diverged" | "identical"; aheadBy: number; baseSha: string; commits: { sha: string; message: string; pullNumber?: number }[]; pulls: { number: number; title: string; url: string; body: string }[] }>;
```

## Docker-Build-Cache

`ARG QUINE_BUILD_SHA` steht in der Laufzeit-Stufe nach den teuren Schichten; ein neuer Wert baut nur die letzten Schichten neu. Wer den Wert vergisst, sieht dauerhaft „Stand unbekannt“.
