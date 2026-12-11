# MCP-Zugang: Speicher der API-Tokens (Vorschlag für das Plugin-SDK)

Umgesetzt: Entscheidung 0032, Baustein A. Das Plugin-SDK (`packages/plugin-sdk/src/index.ts`) bleibt unverändert und kennt keine Tabelle für API-Tokens. Deshalb liegen die Tokens in der Server-Datei `<dataDir>/api-tokens.json` (nur SHA-256-Hash, Name, Benutzer, Höchstrolle, Ablauf, zuletzt benutzt; atomar geschrieben, Rechte 0600).

**Nachteile der Datei:**

- Nicht transaktional und nicht Teil der Datenbank: Eine Sicherung nur der SQLite-Datei enthält die Tokens nicht, nach einer Wiederherstellung wären sie weg (Benutzer müssten neue anlegen). `docs/betrieb.md` Abschnitt 4 (Sicherung) sollte den Datenordner nennen, nicht nur die Datenbank.
- Das Sperren eines Benutzers widerruft die Tokens erst nach dem Commit der Sperre; die Prüfung bei jedem Aufruf (Benutzer gesperrt → 401) deckt die Lücke ab.
- Export und Import kennen die Datei nicht: Tokens gelangen **nie** in einen Export (gewollt, `export-secrets` prüft Secrets); nach einem Import müssen Tokens neu angelegt werden.

**Vorschlag (SDK-Änderung, nicht umgesetzt):** `AuthStore` um eine Tabelle `apiTokens` erweitern (`id`, `tokenHash`, `name`, `userId`, `role`, `createdAt`, `expiresAt`, `lastUsedAt`), mit `findApiTokenByHash(hash)` und `deleteApiTokensOf(userId)` analog zu `findSessionByHash` und `deleteSessionsOf`. Dann entfällt die Datei, das Sperren läuft in derselben Transaktion wie das Löschen der Sitzungen, und Sicherung gilt automatisch. Frage: SDK erweitern und die Datei danach migrieren?
