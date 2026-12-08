# Einstellungen im neuen Layout: offene Annahmen

- **Anzeigename der Ticketquelle:** „GitHub Issues · Label quine“ wird aus `displayName` des Tracker-Plugins (Fallback: Plugin-Name) und `intakeLabel` gebaut. Ohne Tracker: „keine Ticketquelle“. Bitte prüfen, ob das Plugin einen passenden `displayName` meldet.
- **„Global“ vs. „UI“:** Der Auftrag kennt nur Projekt/Global/Worker/Standard. Ein in der UI gesetzter globaler Wert zeigt deshalb den Chip „Global“ (Text daneben weiter „in der UI gesetzt“). „kein Worker gemeldet“ bleibt „unbekannt“ (grau).
- **Reiter und Rollen:** `role="tab"` sitzt auf einem Umschlag um den Link, nicht auf dem Link selbst. Sonst wäre er für `getByRole("link", …)` in `transfer.spec.ts` kein Link mehr.
- **Ein Formular je Seite:** „Zurücksetzen“ ist ein Submit-Knopf im gemeinsamen Formular; die Aktionen werten `reset` zuerst aus und verwerfen/speichern dabei keine anderen Felder (getestet in `settings-actions.test.ts`). Ungespeicherte Eingaben gehen beim Zurücksetzen aber durch das Neuladen der Seite verloren.
- **Nicht ausgeführt:** In der Sandbox sind keine Pakete installiert (`pnpm install --offline` scheitert), vitest und typecheck liefen daher nicht; Playwright läuft nur in der CI.
