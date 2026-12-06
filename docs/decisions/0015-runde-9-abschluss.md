# Entscheidung 0015: Antworten auf die offenen Fragen aus Runde 9 (Abschluss Phase 1)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-phase-1-offene-fragen.md`.

1. **Echter Durchlauf:** Führt der Betreiber vor dem Merge dieses PRs aus (Anleitung `docs/phase-1-abnahme.md`). Der Lauf von `try-pr` ist schon belegt (`plugins/scm-github/VERIFIED.md`), der Playwright-Test läuft in der CI.
2. **`apps/cli`:** Bestätigt. Ein eigenes Paket mit Typen ist besser als lose Skripte.
3. **Strg+C unter Windows:** Bestätigt; die Prüfung von Hand gehört zur Abnahme.
4. **Datenordner im Hauptverzeichnis:** Bestätigt. Daten aus früheren Starts in `apps/server/data` bzw. `plugins/*/data` einmal nach `data/` verschieben (steht in INSTALL.md).
5. **Lücken in `seq`:** Akzeptiert. Die Zählung muss eindeutig und steigend sein, nicht lückenlos.
6. **Web-UI-Passwort:** Reicht für Phase 1, nur hinter HTTPS außerhalb von localhost.
7. und 8. **`doctor`:** Bestätigt.
9. **„Grüne Tests“ im Abnahmeskript:** Das Tor von Phase 1 verlangt einen PR mit grünen Tests. Das Test-Repo bekommt deshalb eine CI (GitHub Actions, `npm test`). Das Skript wartet nach dem PR auf die Prüfungen des Commits (`GET /repos/{owner}/{repo}/commits/{sha}/check-runs`) und meldet „bestanden“ nur, wenn alle erfolgreich sind; ohne Prüfungen meldet es „keine CI im Test-Repo“ als nicht bestanden. Fein granulierte Tokens dürfen Check-Runs nicht zuverlässig lesen (laut Doku nur GitHub-App-Tokens); bei 403 liest das Skript deshalb die Läufe von GitHub Actions zum Commit (`GET /repos/{owner}/{repo}/actions/runs?head_sha=…`, Recht „Actions: Read-only“). Kleine Nachbesserung in diesem PR.
10. **`pnpm test` baut nicht:** Bestätigt (CI baut, `doctor` erkennt veraltete Builds).
