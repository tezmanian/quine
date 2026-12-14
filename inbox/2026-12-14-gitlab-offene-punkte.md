# scm-gitlab: offene Punkte (Baustein B)

Fragen, die ohne echte Instanz nicht zu klären waren; das Plugin nimmt jeweils die vorsichtigere Annahme:

1. **MR-Nummer bei Squash-Commits:** GitLab schreibt standardmäßig keine MR-Nummer in die Squash-Nachricht. `compareToBase` erkennt `(!123)` in der ersten Zeile und `See merge request …!123` im Merge-Commit; sonst fehlt der MR in der Liste. Soll das Plugin stattdessen pro Commit `/repository/commits/{sha}/merge_requests` fragen (ein Aufruf je Commit, Obergrenze 250)? Vorschlag: erst nach manueller Prüfung entscheiden.
2. **Review-Urteile:** GitLab Free kennt keine „Änderungen angefordert“-Reviews; Genehmigungen stehen nur als System-Notiz. Alle Beiträge sind `kind: "comment"`. Soll die Genehmigung (`/approvals`) als `state: "approved"` geliefert werden? Das SDK bleibt dafür unverändert.
3. **Gemeinsamer Client:** Der Client ist nun in drei Paketen kopiert (scm-gitea, tracker-gitea-issues, scm-gitlab). Auslagerung in ein gemeinsames internes Paket wäre bei Baustein C/D sinnvoll (Plugins importieren sich bisher nicht gegenseitig).
