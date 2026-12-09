# e2e-Reihenfolge: Smoke-Test nach anderen Tests

- **Server-Test** (`scheduler.test.ts`, „zweites Projekt mit Altlasten“) läuft grün (lokal ausgeführt): Planen → Ablehnen → Neu planen → Freigeben vergibt den build-Job, auch mit abgebrochener/abhängiger/importierter Altlast in einem anderen Projekt. **Kein Produktfehler** im Scheduler.
- **Ursache: Testaufbau.** Geteilter Fake-Zustand (`planFile`, Sandbox-/SCM-Listen) zwischen Tests und Specs, die nicht auf ihr Projekt beschränkt waren (Archiv/Board zählten fremde Aufgaben, Smoke wählte das Projekt mit mehrdeutigem Label „Projekt“).
- Abhilfe: Steuer-Port (`POST /reset`, `resetFakeState` in `e2e/global-setup.ts`), Fixture `e2e/fixtures/isolated.ts` in allen Specs, eindeutiger Smoke-Projektname, Auswahl über das Formular `chat-form`, Specs auf ihr Projekt gefiltert, `vorlauf.spec.ts` läuft vor smoke.
- `zz-archive.spec.ts` → `archive.spec.ts`, `zz-board-filter.spec.ts` → `board-filter.spec.ts` zurückbenannt.
- Nicht ausgeführt: e2e (kein Browser in der Sandbox); die CI prüft das.
