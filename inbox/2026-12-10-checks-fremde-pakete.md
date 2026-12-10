# Vorschlag: Hinweis ins Ticket, wenn nur fremde Pakete rot sind (checks.foreignRed)

Aufgabenpunkt 2 („Bei rot nur wegen Paketen, die der Branch nicht ändert, einen Hinweis ins Ticket“) ist **noch nicht umgesetzt**.

## Vorschlag

Einstellung `checks.foreignRed` (je Projekt): `off` | `note`. Bei `note` schreibt Quine einen Hinweis ins Ticket, wenn die rote Prüfung nur Pakete betrifft, die der Branch nicht ändert, statt nur zu scheitern.

## Offene Fragen

- Paketerkennung: aus der Prüfausgabe (Pfade, Paketnamen) oder aus dem Diff des Branches? Beides ist fehleranfällig bei Monorepos mit eigenen Skripten.
- Server-API: Es gibt keinen Weg für den Worker, einen Hinweis ins Ticket zu schreiben (nur der Server schreibt); nötig wäre z. B. ein Feld in `POST /jobs/:id/fail`.
- Standardwert: `off` (kein geändertes Verhalten) oder `note`?

Die Einstellung ist bewusst nicht im Register (`settings.ts`), solange es keine Umsetzung gibt: Eine wirkungslose Einstellung wäre irreführend.
