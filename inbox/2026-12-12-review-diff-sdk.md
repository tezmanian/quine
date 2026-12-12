# Review in Quine: Diff über das SCM-Plugin (Vorschlag fürs SDK)

Der Reiter „Änderungen“ braucht den Diff eines Pull Requests. `packages/plugin-sdk/src/index.ts` hat dafür keine Methode und darf von Agents nicht geändert werden. Umgesetzt ist deshalb eine **Zusatzmethode des GitHub-Plugins außerhalb des SDK** (`getPullRequestDiff`, vom Server per Duck-Typing erkannt, wie `commitsBehindBase` in `inbox/2026-12-10-auto-merge.md`). Andere SCM-Plugins zeigen nur den Patch des letzten Laufs (heute nur bei gescheiterten Läufen gespeichert, Entscheidung 0019); sonst zeigt die UI „Diff nicht verfügbar“ mit Link zum PR.

**Vorschlag:** `ScmProvider` um eine optionale Methode erweitern und den Duck-Typ im Server ersetzen:

```ts
getPullRequestDiff?(repoUrl: string, number: number, opts?: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number }): Promise<{
  headSha: string;
  files: {
    path: string;
    previousPath?: string;
    status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "other";
    additions: number;
    deletions: number;
    /** Unified-Diff-Hunks dieser Datei (ab `@@`), fehlt bei Binärdateien oder wenn der Hoster ihn nicht liefert */
    patch?: string;
    /** Patch fehlt oder ist gekürzt (zu groß für den Hoster oder über der Grenze) */
    truncated?: boolean;
    binary?: boolean;
  }[];
  /** Dateiliste oder Inhalt wurde gekürzt (mehr Dateien oder Bytes als die Grenzen) */
  truncated: boolean;
  /** So viele Dateien fehlen wegen der Grenze */
  omittedFiles: number;
}>;
```

Eigene Grenzen im GitHub-Plugin: höchstens 300 Dateien, 200 KB je Datei, 2 MB gesamt. Zusätzlich offen für PR-Gruppen (0039): Der Server braucht die Repo-ID je PR selbst; das SDK muss dafür nichts liefern.

Ebenfalls sinnvoll (nicht umgesetzt): `ScmProvider.requestReview`/Inline-Kommentare, damit „Änderungen anfordern“ Kommentare an der Zeile in den PR schreiben kann. Heute geht der Kommentar als normaler PR-Kommentar.
