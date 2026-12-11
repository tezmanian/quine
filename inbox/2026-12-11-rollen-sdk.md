# Rollen und Projektrollen: Vorschlag für das Plugin-SDK (Entscheidung 0038, Baustein A)

Umgesetzt: Entscheidung 0038, Baustein A, im Server. `packages/plugin-sdk/src/index.ts` bleibt unverändert. Das hat drei Folgen, über die ein Mensch entscheiden sollte.

**1. `maintainer` ist nur ein Server-Typ.** `UserRole` im SDK kennt `viewer | member | admin`. Der Server führt `Role = UserRole | "maintainer"` und `ProjectRole = Role | "none"` (`apps/server/src/roles.ts`). Die Spalte `users.role` (Text ohne CHECK in `storage-sqlite`) nimmt `maintainer` per Cast auf. Andere Storage-Plugins müssten das ebenfalls zulassen.

**2. Projektrollen und Verlauf liegen in einer Datei, nicht in der Datenbank.** Entscheidung 0038, Abschnitt 2, sieht die Datenbank vor. Ohne SDK-Änderung liegen sie in `<dataDir>/project-roles.json` (atomar geschrieben, nur der Server schreibt), hinter der Schnittstelle `ProjectRoles` (`apps/server/src/project-roles.ts`). Nachteile wie bei `api-tokens.json` (siehe `2026-12-10-mcp-token-speicher.md`): Eine Sicherung nur der SQLite-Datei enthält sie nicht, Export/Import kennen sie nicht.

**3. Der Merker der einmaligen Übernahme (`member` → `maintainer`) liegt ebenfalls in dieser Datei**, nicht in der Datenbank. Er wird erst nach dem Umstellen der Benutzer geschrieben. Wird die Datei gelöscht oder aus einer Sicherung ohne sie wiederhergestellt, läuft die Übernahme beim nächsten Start noch einmal und macht dann auch neue `member` zu `maintainer`. Mehrere Server-Prozesse auf demselben Datenordner sind nicht vorgesehen.

**Vorschlag (SDK-Änderung, nicht umgesetzt):**

- `UserRole` um `"maintainer"` erweitern.
- `AuthStore` um ein Repo `projectRoles` erweitern (`projectId`, `userId`, `role` inkl. `none`, `updatedAt`), mit einem Verlauf (`projectRoleHistory`: wer, wann, alt → neu).
- Einen Merker für Einmal-Übernahmen in der Datenbank (z. B. Tabelle `migrations` mit Schlüssel und Zeitpunkt).

Danach entfällt die Datei, und Sicherung, Transaktionen und Export gelten automatisch. Frage: SDK erweitern und die Datei danach migrieren?
