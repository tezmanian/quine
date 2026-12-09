# Fragen zu `sandbox.setupCommand`

Stand der Umsetzung: siehe SPEC.md („Vorbereitung der Sandbox“) und ARCHITECTURE.md.

1. **Einheit von `sandbox.setupTimeoutMinutes`:** Wie `checks.timeoutMinutes` mit Einheit `count` (Minuten im Namen, gespeichert in Minuten). Die offene Frage dazu steht schon in `inbox/2026-12-08-pruefungen-vor-dem-push.md`.
2. **`enforce` und fehlgeschlagene Vorbereitung:** Umgesetzt: Der Agent startet im Bau nicht, der Lauf endet vor dem Push wie bei roter Prüfung. Alternative: Agent trotzdem starten und nur den Push verhindern. Bei Plan, Review und Konfliktlösung ohne Prüfbefehl (enforce wirkt dort nicht) läuft der Agent immer weiter.
3. **Kein Lauf der Vorbereitung ohne Agent:** Bei einem Konflikt, der ohne Konfliktdateien gemergt wird, läuft kein Agent und deshalb auch keine Vorbereitung (die erzwungene Prüfung bringt ihre Installation selbst mit).
4. **`node_modules` im Arbeitsbaum:** Steht es nicht in `.gitignore`, würden Zwischensicherung und Commit es einsammeln. Der Worker schließt es nicht selbst aus; die Doku empfiehlt `.gitignore`. Soll der Worker `node_modules` zusätzlich ausschließen?
5. **Cache für den pnpm-Store (optional) – nicht umgesetzt:** `SandboxProvider.create` kennt nur `mounts` mit Host-Pfad. Ein beschreibbarer Store je Projekt, den der Agent in der Sandbox ebenfalls sieht, könnte vom Agent (oder vom Setup-Befehl) manipuliert werden und spätere Läufe vergiften; das würde die Sandbox-Grenzen aufweichen. Vorschlag für das SDK (`packages/plugin-sdk/src/index.ts` darf ich nicht ändern): ein benanntes Volume je Projekt nur für den Store-Pfad, das nur während der Vorbereitung beschreibbar und für den Agent nur lesbar ist. Bis dahin lädt jeder Lauf neu.
