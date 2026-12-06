# Entscheidung 0012: Antworten auf die offenen Fragen aus Runde 7 (SCM, Push, PR)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-scm-github-offene-fragen.md`. Diese Datei ist die Freigabe für die genannten Änderungen an `packages/plugin-sdk`.

## SDK-Änderungen

1. **`Run.pullRequest?: { number; url }`** ist im SDK. `RunWithPr` im Server und die Sonderbehandlung im Storage entfallen (Runde 7b).
2. **Private Repos:** Muss vor dem Einsatz an `tezmanian/quine` (privat) gehen. Neu: `SandboxProvider.create({ …, gitEnv? })`. Das Sandbox-Plugin gibt `gitEnv` nur an den Klon-Prozess auf dem Host, nie in den Container, nie ins Log. Der Worker füllt es aus `ScmProvider.gitAuth` (Runde 7b).
7. **`Workspace.hostPath?`:** Neu im SDK. Das Docker-Plugin setzt es; der Worker benutzt es für Commit und Push statt den Pfad aus `workDir` zu berechnen (Runde 7b).

## Bestätigt

3. `result.files` (höchstens 2000 Pfade) neben `result.push`: passt.
4. PR-Fehler lässt den Build-Job scheitern: für Phase 1 akzeptiert. Ein eigener Schritt „PR öffnen“ kommt, wenn es sich im Betrieb als lästig zeigt.
5. PR innerhalb von `complete`: akzeptiert, weil die Wiederholung idempotent ist.
6. Ein SCM-Plugin je Worker: passt bis GitLab.
8. Feste Liste erlaubter Git-Schlüssel im Klon: gewollt. Bei Fehlalarm nach einem Git-Update die Liste in `apps/worker/src/push.ts` erweitern.
9. Push an die URL statt an `origin`: richtig.
10. **Branches aufräumen:** Im Repo-Hoster „Automatically delete head branches“ einschalten (Teil der Installationsanleitung, Runde 9).
11. PR-Abfrage jede Minute: passt für Phase 1; ETag oder Webhooks später.
12. Server-Tests brauchen gebaute Plugins: Die CI baut jetzt vor den Tests (`pnpm -r build`).
13. `NUL` unter Windows: passt.
14. `msw` statt `nock`: akzeptiert.

## Im Review gefunden

- Der Test „der Agent verändert die Git-Konfiguration des Klons“ lief nur unter Windows grün. Unter Linux lässt `include.path=/etc/passwd` schon das Lesen der Konfiguration scheitern, und die Fehlermeldung enthielt die Ausgabe von Git mit Werten aus der vom Agenten beschriebenen Konfiguration. Die Meldung „nicht lesbar“ enthält jetzt keine Git-Ausgabe mehr; der Test akzeptiert beide Meldungen (in beiden Fällen kein Push).
