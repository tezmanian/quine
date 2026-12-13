# Vorschlag: mehrere Repos in `sandbox.create` (Entscheidung 0039, Baustein A)

## Problem

`SandboxProvider.create` kennt genau ein Repo (`repoUrl`). Für Projekte mit mehreren Repos (Entscheidung 0039) braucht der Worker
`/workspace/<id>/` je Repo. `packages/plugin-sdk/src/index.ts` darf ich nicht ändern; deshalb gilt eine Behelfslösung im Worker:

- Das Haupt-Repo bleibt der von `sandbox.create` angelegte Klon unter `/workspace`; `/workspace/<haupt-id>` ist ein Verweis (`ln -s . …`).
- Weitere Repos klont der Worker auf dem Host (`ScmProvider.cloneUrl`/`gitAuth` je Repo, Zugangsdaten nur in der Umgebung des Git-Prozesses)
  und übergibt sie als `mounts` mit Ziel `/workspace/<id>` (beschreibbar, Quelle unter `writableMountRoots`).
- Alle Repo-Ordner stehen in `.git/info/exclude` des Haupt-Repos.

## Befund mit dem echten Plugin

`plugins/sandbox-docker/src/validate.ts` (`validateMounts`) lehnt jedes Mount-Ziel `/workspace` und `/workspace/…` ab
(„Mount: Ziel … ist nicht erlaubt“). Damit scheitert `sandbox.create` bei Projekten mit mehreren Repos mit dem echten Docker-Plugin.
(Stand vorher; siehe „Umgesetzt“.) Projekte mit einem Repo sind unverändert. Die Logik (Klonen, Pfade, Vorbereitung und Prüfungen je Repo, Prompt, Skills) ist fertig und
mit der Fake-Sandbox getestet.

## Vorschlag für das SDK

```ts
create(input: {
  repoUrl: string;            // Haupt-Repo, wie bisher (Pfad: /workspace, bei mehreren Repos /workspace/<id>)
  branch: string;
  /** Weitere Repos; das Plugin klont sie wie das Haupt-Repo (mit gitEnv je Repo) nach /workspace/<id> */
  repos?: { id: string; repoUrl: string; branch: string; gitEnv?: Record<string, string> }[];
  /** ID des Haupt-Repos; gesetzt ⇒ alle Repos liegen unter /workspace/<id> */
  mainId?: string;
  …
}): Promise<Workspace & { id: Id; repoPaths?: Record<string, { path: string; hostPath?: string }> }>;
```

- Das Plugin legt die Klone an, setzt die Branches und hängt sie ein; `gitEnv` je Repo bleibt auf dem Host.
- `Workspace` nennt je Repo `path` und `hostPath`, damit Commit und Push je Repo (Baustein B) auf dem Host laufen.
- Ohne `repos` ändert sich nichts (Ein-Repo-Projekte).

## Umgesetzt (Behelf ohne SDK-Änderung)

- `validateMounts` erlaubt Ziele genau der Form `/workspace/<id>` (`[a-z0-9-]{1,20}`), nur beschreibbar, nur mit Quelle unter `writableMountRoots`
  (auch der reale Pfad) und ohne Symlink als Quelle. `/workspace`, `/workspace/.git` und tiefere Pfade bleiben verboten.
- Das Docker-Plugin meldet `capabilities.multiRepoMounts = true` (Duck-Typing, SDK unverändert; zusätzlich Auskunft in `quine-plugin.json`).
- Der Worker lässt Mehr-Repo-Projekte nur zu, wenn das Sandbox-Plugin die Fähigkeit meldet; sonst scheitert der Lauf vor dem Klonen mit klarer Meldung.
- Voraussetzung: `writableMountRoots` des Docker-Plugins enthält den Klon-Ordner des Workers für weitere Repos.
- Integrationstest mit echtem Docker (`plugins/sandbox-docker/test/integration.test.ts`) zeigt Sichtbarkeit, Schreibbarkeit und Commit je Repo; dort
  lässt sich auch beobachten, wie Docker den Mountpunkt im bind-gemounteten Klon des Haupt-Repos anlegt (in der Sandbox ohne Docker nicht gelaufen).

Der SDK-Vorschlag oben bleibt als späterer Punkt.

Alternative ohne SDK-Änderung (jetzt umgesetzt): `validateMounts` erlaubt Mount-Ziele unter `/workspace/<id>`, wenn die Quelle unter `writableMountRoots`
liegt und der Name ein Repo-ID-Muster (`[a-z0-9-]{1,20}`) hat. Das Haupt-Repo bleibt dann unter `/workspace`.
