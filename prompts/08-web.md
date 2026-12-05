Lies AGENTS.md, SPEC.md und ARCHITECTURE.md. Ändere packages/plugin-sdk nicht. Offene Fragen nach inbox/. Fertig ist die Runde erst, wenn `pnpm test` und `pnpm typecheck` grün sind.

Aufgabe: Lege `apps/web` an (Next.js App Router, TypeScript, Tailwind, shadcn/ui; aktuelle Doku prüfen).

Seiten:
- **Projekte:** Liste, Projekt anlegen (Repo-URL, Automatisierungsstufe, parallele Läufe).
- **Chat:** Aufgabe in natürlicher Sprache an ein Projekt geben.
- **Aufgaben:** Board nach `TaskStatus`.
- **Aufgabe im Detail:** Plan mit Freigeben/Ablehnen (mit Kommentar), Live-Log der Läufe über WebSocket, Freigabe-Anfragen des Agents, Link zum Pull Request, Diff-Ansicht.
- **Plugins:** installierte Plugins, Konfigurationsformular aus `configSchema`.

Nur die REST- und WebSocket-API des Servers benutzen. Playwright-Smoke-Test: Projekt anlegen, Aufgabe senden, Plan freigeben (gegen Server mit Fake-Agent).
