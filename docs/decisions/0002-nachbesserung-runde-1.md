# Entscheidung 0002: Auslegungen aus der Nachbesserung von Runde 1

Stand: 2026-12-05 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-05-core-nachbesserung-0001.md`.

1. **`plan-approved` in Autopilot:** Erlaubt, Ziel `queued`. Die Automatisierungsstufe ist eine Projekteinstellung und kann sich ändern, während eine Aufgabe in `awaiting-approval` wartet. Ohne diesen Übergang bliebe die Aufgabe hängen.
2. **`retry` ohne `hasApprovedPlan`:** Werfen ist richtig, so bestätigt.
3. **Wildcards:** Bestätigt. `*.tld`, `*` an anderer Stelle sowie Schema und Port sind im Manifest verboten. Ports kommen bei Bedarf als eigenes Feld, nicht im Hostnamen.
4. **Bauen:** Bestätigt. `pnpm typecheck` und `pnpm test` ohne Build, `pnpm -r build` für Artefakte.

Beantwortete Fragen werden aus `inbox/` entfernt; die Antworten stehen in `docs/decisions/`.
