# e2e-Reihenfolge: Smoke-Test nach anderen Tests

- Ursache nicht bestätigt: In der Sandbox fehlen `node_modules` (kein Netz), weder Server-Test noch e2e ließen sich ausführen. Der neue Server-Test (`scheduler.test.ts`, „zweites Projekt mit Altlasten“) ist ungeprüft; Ist er grün, liegt der Fehler im Testaufbau.
- Wahrscheinlichste Ursache: Das Chat-Formular wählt `projects[0]`; die Aufgabe des Smoke-Tests landete im Projekt eines früheren Tests. Smoke wählt das Projekt jetzt ausdrücklich und hängt nicht mehr von `PR #1` ab.
- `archive.spec.ts` / `board-filter.spec.ts` (PR #147/#151) gibt es auf diesem Branch nicht (auch keine `zz-`-Dateien); das Umbenennen entfällt hier und gehört in diese PRs.
- Bitte in der CI prüfen: smoke nach `archive.spec.ts`. Bleibt es rot, Run-/Job-Zustand per API im e2e ausgeben.
