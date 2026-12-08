# Entscheidung 0026: Der Agent committet in Schritten

Stand: 2026-12-08 · freigegeben durch den Betreiber. Ändert Entscheidung 0011 (Punkt 2, „Worker committet nach dem Lauf“).

Bisher sagt der Prompt „Committe nicht und pushe nicht“; der Worker macht nach dem Lauf **einen** Commit. Grund war die Prüfung auf Secrets vor dem Commit. Seit #37 prüft der Worker aber auch Commits, die schon im Branch liegen (`scanCommits`); der eine große Commit ist deshalb nicht mehr nötig und macht PRs schwerer zu lesen.

## Festlegung

1. **Build und CI-Reparatur:** Der Agent committet **lokal in sinnvollen Schritten** (je abgeschlossener Teilschritt, Tests grün), Nachricht kurz auf Deutsch im Stil `<paket>: <was>`. Er **pusht nie** (er hat keine Zugangsdaten). Plan- und Review-Läufe committen weiter nichts.
2. **Identität:** Der Worker gibt der Sandbox `GIT_AUTHOR_*`/`GIT_COMMITTER_*` mit (`QUINE_GIT_AUTHOR_NAME`/`EMAIL`), damit alle Commits dieselbe Identität haben.
3. **Nach dem Lauf (Host):** Übrige Änderungen kommen wie bisher in einen letzten Commit (`<Titel der Aufgabe>` + `Quine-Task: <taskId>`). Danach prüft der Worker **alle neuen Commits** seit der Basis, bevor er pusht:
   - Basis (`origin/<Branch>` oder bei neuem Branch `origin/HEAD`) ist Vorfahre von HEAD; sonst (umgeschriebene Geschichte, Rebase auf anderes) kein Push, klare Meldung.
   - Keine Merge-Commits, kein Commit ändert etwas unter `.quine/`.
   - Secret-Prüfung über alle neuen Commits (vorhanden, mit allen Formen aus #66).
   - Stimmt die Identität eines Commits nicht, nur ein Hinweis im Live-Log (kein Abbruch).
4. **Push** weiter einmal am Ende des Laufs, ohne Force. Zwischenstände sichert weiter `quine-wip/<Aufgabe>` (0019).
5. **Merge:** auf `main` weiter als Squash; die Schritte sind im PR sichtbar, `main` bleibt ein Commit je PR.

## Später

Commit-Nachrichten im PR-Text auflisten; Trailer `Quine-Task` auch an den Commits des Agents.
