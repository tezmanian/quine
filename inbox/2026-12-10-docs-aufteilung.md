# Vorschlag: SPEC.md und ARCHITECTURE.md nach Bereichen aufteilen

Nur ein Vorschlag, nichts umgesetzt. Wie bei den Sprachdateien (siehe `apps/web/src/messages/<sprache>/`) sind auch `SPEC.md` und `ARCHITECTURE.md` Konflikt-Schwerpunkte, weil fast jeder PR sie ändert (AGENTS.md: „Wenn sich Verhalten ändert … im selben PR anpassen“).

## Vorschlag

- `docs/spec/<bereich>.md` und `docs/architecture/<bereich>.md`, Bereiche entlang der bestehenden Überschriften (z. B. `plan-review`, `settings`, `transfer`, `workers`, `web-ui`, `i18n`, `auth`).
- `SPEC.md` und `ARCHITECTURE.md` bleiben als kurze Einstiegsseiten mit Inhaltsverzeichnis und Links.
- AGENTS.md: „Lies `SPEC.md` und `ARCHITECTURE.md`“ wird zu „Lies die Einstiegsseiten und die Bereiche der Aufgabe“.

## Offen / Risiken

- Verweise wie „SPEC.md Zeile 109“ und Links auf Anker in Entscheidungen, Code-Kommentaren und Tests müssten angepasst werden.
- Agents lesen heute je eine Datei komplett; bei Aufteilung brauchen sie eine klare Zuordnung (Index), sonst übersehen sie Regeln.
- `.github/workflows/ci.yml` ignoriert `**/*.md` bereits; `docs/**` auch, daher keine CI-Änderung nötig.
- Einmaliger Konflikt für offene PRs, die SPEC/ARCHITECTURE ändern.
