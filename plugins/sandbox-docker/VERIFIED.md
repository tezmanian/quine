# Verifizierung mit echtem Docker

| Datum | Umgebung | Ergebnis |
| --- | --- | --- |
| 2026-12-06 | GitHub Actions, ubuntu-latest (Linux, Docker Engine) | Image gebaut; Integrationstests: Isolation ohne Netz, Allowlist über Egress-Proxy, direkte Verbindungen gesperrt, Zeitlimit, Aufräumen. Eine falsche Erwartung im Test (Log-Zeile vor Namensauflösung) korrigiert. |
| offen | Windows, Docker Desktop | vom Betreiber einmal von Hand: `pnpm --filter @quine/plugin-sandbox-docker test` bei laufendem Docker Desktop |
