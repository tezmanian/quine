# Stufen-Diagramm: Daten-Lücke PR-Gruppe (0039)

**Lücke:** Der Server liefert in `TaskView` nur einen einzelnen `pullRequest`. Die PR-Gruppe aus Entscheidung 0039 (ein PR je Repo) ist noch nicht in der API (Baustein B/C von 0039).

**Stand im Web:** `TaskView.prGroup?` (optional) in `apps/web/src/lib/types.ts`; das Stufen-Diagramm zeigt unter „Merge“ einen Unterknoten je Repo, solange `prGroup` fehlt (ältere Server) nur den Einzel-PR aus `pullRequest`.

**Vorschlag für die Server-API** (`GET /api/tasks/:id`):

```ts
prGroup?: { repo: string; number: number; url: string; ci?: "running" | "failed" | "passed"; merged?: boolean }[];
```

- `repo`: Anzeigename des Repos; ein Eintrag je PR der Gruppe, `pullRequest` bleibt der Haupt-PR (Kompatibilität).
- `merged` pro Repo, damit teilweise gemergte Gruppen sichtbar sind.
- `packages/plugin-sdk` bleibt unverändert.

**Offene Frage:** Soll `ci` je Repo vom Server aggregiert kommen oder aus den Check-Läufen je Repo abgeleitet werden?
