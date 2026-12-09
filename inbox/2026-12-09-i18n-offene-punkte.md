# Mehrsprachige Web-UI: offene Punkte

## Noch nicht umgestellt (Folgearbeit, gleiche Technik wie die umgestellten Teile)

Umgestellt sind Infrastruktur (`src/i18n`, `src/messages`), Menü, Seitenleiste, Benutzermenü, Worker-Anzeige, Board, Kopf der Aufgabenseite, Review, Verlauf, Projektliste/-übersicht, Anmeldung, Passwort ändern, Meldungen der Server Actions, Status-/Phasen-/Stufen-/Rollen-Bezeichnungen. **Noch deutsch** sind:

- Komponenten: `plan-card`, `task-controls`, `task-steps`, `last-run`, `run-patch`, `chat-form`, `archive-*`, `settings-*`, `plugin-config-form`, `project-forms` (Beschriftungen), `project-pause`, `project-select`, `transfer-import`, `admin-users`/`create-user-form` (außer Rollen/Datum), `one-time-password`, `server-error-banner`, `worker-list`, `section-nav`, `settings-nav`, Titel (`metadata`) der Unterseiten.
- Seiten: `/tasks` (Archiv), `/chat`, `/plugins`, `/settings`, `/admin/*`, Rest von `/projects/[id]`.
- Reine `lib`-Funktionen mit deutschem Text: `archive`, `task-steps`, `transfer`, `patch`, `checks-log`, `merge-history` (`describeEvent`), `project-form`, `settings-form`, `settings-page`, `config-form`, `user-names`, `pause` (Hinweistexte), `server-client` (Meldung „Server nicht erreichbar“).
- Weitere `toLocale*`-Aufrufe (`settings-page`, `transfer`, `transfer-import`, `run-patch`) auf `createFormat` umstellen; `plan-card` nutzt `formatTime` noch mit Standardsprache.
- `no-permission`: der Parameter `what` wird von den Aufrufern noch auf Deutsch übergeben.
- Playwright: `e2e/zz-i18n.spec.ts` (nicht `i18n.spec.ts`, weil der Smoke-Test scheitert, wenn vorher ein anderer e2e-Test lief) konnte in der Sandbox nicht laufen; die CI prüft es.

## Fragen

1. **Einstellungen:** `apps/server/src/settings.ts` liefert Label und Beschreibung auf Deutsch. Vorgesehen sind die Schlüssel `settings.<id>.label/.description` und `settings.group.<id>.title/.description` (Rückfall: Text des Servers). Der Server muss dafür nichts ändern; sollen die Schlüssel für alle ca. Einstellungen sofort angelegt werden oder bei Bedarf?
2. **Fehlercodes mit Angaben:** Viele Codes (`plan_already_decided`, `unknown_tracker_plugin`, `invalid_settings`, …) tragen Namen/IDs in der deutschen Meldung. Übersetzt sind nur Codes mit festem Text. Für den Rest bräuchte die API `error.params` (z. B. `{ "plugin": "x" }`), damit die UI Platzhalter füllen kann. Soll das ein eigener Baustein werden?
3. **Texte, die der Server in Aufgaben/Ereignisse schreibt** (Verlaufseinträge, Worker-Meldungen, `server.error`) sind fertig deutsch und erscheinen in der englischen UI auf Deutsch. Lösung wäre ein Ereignis mit Schlüssel und Parametern statt Text (API-/SDK-Änderung, braucht Entscheidung).
4. **Rollennamen:** Die Rollen `viewer`/`member`/`admin` sind übersetzt (Betrachter/Mitglied/Admin, Viewer/Member/Admin). Sollen sie in der englischen UI so bleiben oder in der Datenbank/API weiter nur als Kennung auftreten? (Aktuell nur Anzeige.)
5. **Datum im Log:** Uhrzeiten im Live-Log bleiben 24-Stunden-Zeit (`HH:MM:SS`), auch auf Englisch, damit sie mit dem Server-Log übereinstimmen.
