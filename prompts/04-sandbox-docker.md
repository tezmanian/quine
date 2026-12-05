Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `plugins/sandbox-docker` an, das `SandboxProvider` erfüllt.

- `create`: klont das Repo in einen Git-Worktree unter einem Arbeitsordner, startet einen Container (Standard-Image mit Node, Git und den Agent-CLIs; Dockerfile in `plugins/sandbox-docker/image/`), hängt den Worktree ein und die angegebenen Mounts (CLI-Anmeldeordner nur lesend).
- Netzwerk: eigenes Docker-Netz mit Egress-Proxy oder Firewall-Regeln, nur Hosts aus `networkAllow`. Wenn das auf der Plattform nicht sauber geht: Grenze in `inbox/` dokumentieren.
- `exec` mit Timeout; `destroy` entfernt Container und Worktree.

Tests: Integrationstest create → exec `git status` → destroy; Test, dass ein nicht erlaubter Host nicht erreichbar ist (überspringen, wenn Docker fehlt).
