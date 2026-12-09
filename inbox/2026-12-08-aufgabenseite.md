# Aufgabenseite: offene Punkte

1. **Plan hat kein Erstellungsdatum** (`plugin-sdk` bleibt unverändert). „Plan N · erstellt HH:MM“ und der Verlaufseintrag „Plan geschrieben“ nehmen das Ende des n-ten erfolgreichen plan-Laufs; fehlt er, fehlt die Zeit. Vorschlag: `createdAt` am `Plan`.
2. **Nummer „#80“** gibt es nur bei Ticket-Aufgaben (Zahl am Ende von `source.externalId`). Bei Chat-Aufgaben steht die Kurz-ID (`#abcdef12`) im Pfad. Passt das?
3. **Stufe bei `failed`/`cancelled`:** nicht gespeichert, geschätzt aus der Phase des zuletzt gestarteten Laufs (plan/analyze → Planung, build → Bau, check/review → Prüfung); ohne Lauf Planung (mit freigegebenem Plan: Bau).
4. **Ticket-Link** („Ticket #N auf GitHub“) erscheint, wenn `source.url` gesetzt ist; bei anderen Quellen als Ticket heißt er „Ticket auf GitHub“ – der Hoster steht nicht in den Daten.
5. **Erste Stufe** heißt „Chat“ (chat), „Ticket“ (tracker), sonst „Aufgabe“ (schedule/api).
6. **„Wartet auf“:** Externe Blocker (`externalId`s) sind Text ohne Link, weil die API keine URL liefert.
7. **Prio-Chip** erscheint bei Priorität 0 und 1 (Text „Prio 0/1“).
8. **Nicht ausgeführt:** In der Sandbox fehlen die Pakete (`pnpm install --offline` scheitert), daher liefen weder vitest noch typecheck noch Playwright; das prüft die CI. Der e2e-Test setzt voraus, dass der Test-Agent nach einer Ablehnung neu plant.
9. Das volle Live-Log liegt jetzt in einem `<details>` („Ganzes Log öffnen“); die Dateiliste je Lauf (`files-<phase>`) ist erst nach dem Aufklappen sichtbar.
