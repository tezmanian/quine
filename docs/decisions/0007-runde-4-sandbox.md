# Entscheidung 0007: Antworten auf die offenen Fragen aus Runde 4 (sandbox-docker)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-sandbox-docker-offene-fragen.md`.

## Prüfung mit echtem Docker

Die Integrationstests laufen in der CI (`ubuntu-latest` hat Docker) und müssen dort grün sein. Unter Windows mit Docker Desktop prüft der Betreiber sie einmal von Hand (`pnpm --filter @quine/plugin-sandbox-docker test` bei laufendem Docker Desktop) und hält das Ergebnis in `plugins/sandbox-docker/VERIFIED.md` fest.

## Auslegungen

1. **Eigener Klon je Lauf statt `git worktree`:** Einverstanden. Isolation geht vor Platz und Zeit. Ein gemeinsamer Cache ist eine spätere Optimierung.
2. **Klon auf dem Rechner des Workers:** Einverstanden. Der Worker braucht dafür Zugriff auf den Repo-Hoster; das ist ohnehin der Fall.
3. **SSRF über `repoUrl`:** Ja, ausschließen, und zwar früh: Der Server prüft `repoUrl` beim Anlegen eines Projekts gegen die Hosts aus `permissions.network` des gewählten SCM-Plugins (z. B. nur `github.com`). Die Prüfung im Sandbox-Plugin bleibt als zweite Linie. Umsetzung in Runde 7 (GitHub-SCM), weil erst dann ein SCM-Plugin existiert.
4. **Exitcode 124 bei Zeitüberschreitung:** Passt so, mit der Zeile in `stderr`.

## Grenzen der Netzsperre

Akzeptiert: nur HTTP/HTTPS, Hostnamen statt Inhalte, Werkzeuge ohne Proxy-Unterstützung scheitern (fail closed). `networkAllow` stammt immer aus `PluginHost.permissionsOf` des Agent-Plugins plus der nötigen Paket-Registries, nie aus Benutzereingaben.

## Für Runde 5, 6 und 7

5. **Anmeldeordner:** Wird in Runde 5 mit einem echten Lauf entschieden. Bedingung: Die Anmeldung auf dem Rechner des Workers muss danach weiter gültig sein (Token-Erneuerung im Container darf die Anmeldung auf dem Host nicht entwerten). Der Ansatz, der das erfüllt, wird in `plugins/agent-claude-code/VERIFIED.md` dokumentiert.
6. **Push:** Variante (a). Der Worker pusht nach dem Lauf auf dem Host, der Push-Token kommt nie in die Sandbox. Alle Git-Befehle des Workers auf dem Klon laufen mit `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, und es wird nur der Arbeits-Branch gepusht (`git push origin HEAD:refs/heads/<branch>`), nie `--all`, nie Tags. Umsetzung in Runde 6/7.
7. **Verwaiste Sandboxes:** Ja. Der Worker ruft beim Start `list()` auf und entfernt mit `destroy()` alles, was nicht zu einem laufenden Job gehört. Umsetzung in Runde 6.
8. **Versionen im Image:** Festlegen. Das Dockerfile bekommt feste Standardwerte für `CLAUDE_CODE_VERSION` und `CODEX_VERSION` statt `latest`, und `node:22-bookworm-slim` wird auf einen Digest festgelegt. Aktualisiert wird bewusst per PR. Umsetzung in Runde 5, wenn die echte CLI-Version geprüft wird.
9. **Ressourcenstandards:** Passen als Startwerte.
