# Vorschlag: Interne MCP-Ziele (IP, localhost) in der Sandbox

**Stand:** Intern markierte MCP-Server müssen Hostnamen mit Domain nutzen (`wiki.corp`). Die Sandbox (`normalizeAllowList` in `plugins/sandbox-docker/src/validate.ts`, Egress-Proxy `image/egress-proxy.mjs`) lehnt IP-Adressen, `localhost` und Namen ohne Domain ab. Quine verwirft sie deshalb vor `sandbox.create` (Server beim Speichern, Worker je Lauf) und meldet das im Live-Log bzw. als `warnings` im Testaufruf.

**Offene Entscheidung:** Sollen interne Server mit IP oder `localhost` unterstützt werden?

**Vorschlag (nicht umgesetzt):**
- Eigener, ausdrücklich markierter Eintragstyp für die Allowlist (z. B. `ip:10.0.0.5:8080` mit Port), nur für Server mit `internal: true`.
- `validate.ts` und den Egress-Proxy gemeinsam erweitern: exakte IP/Port-Paare, keine Bereiche, keine Metadaten-Adressen (169.254.169.254), keine Link-Local-Bereiche, DNS-Rebinding-Schutz (aufgelöste Adresse gegen Eintrag prüfen).
- `localhost` des Hosts ist aus dem Container nicht erreichbar; dafür wäre ein benannter Host-Alias nötig (eigene Entscheidung zum Netzmodell).
- Bis dahin gilt: interne Ziele nur über Namen mit Domain, die der Egress-Proxy auflösen kann.
