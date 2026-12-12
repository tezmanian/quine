# Aufbewahrung der Lauf-Dateien: offene Punkte

- **Export/Import (Entscheidung 0024):** Der Export nimmt Verläufe und Patches mit, die es noch gibt; gelöschte Läufe haben keine Datei und werden ohne Verlauf exportiert. `runs-pruned.json` ist nicht Teil des Exports. Nach einem Import fehlt der Marker, ein gelöschter Verlauf gilt dann als „nie vorhanden“ (kein Hinweis). Frage: Marker mit exportieren?
- **#280 / `run-usage.json`:** `RunUsage` (`<dataDir>/run-usage.json`) ist hier nicht in der Löschliste, weil der Eintrag klein ist und die Kosten-Anzeige ihn braucht. Soll #280 die Anzahl der Dateien je Lauf begrenzen, trägt es eine weitere `RunFileKind` in `quine.ts` ein (`deleteRunFiles` in `run-files.ts`); die Größenmessung (`scanRunFiles`) kennt nur `runs/`.
- **„Archiviert“:** Es gibt keinen eigenen Aufgabenstatus. Angenommen: `done`, `cancelled`, `rejected` (Frist `runs.retentionDays`) und `failed` (Frist `runs.retentionDaysFailed`). Die Handarchivierung (`task-archive.json`) wird nicht ausgewertet; Frage: soll sie die Frist verkürzen?
- **Entscheidung:** Vorschlag für `docs/decisions` (Aufbewahrung der Lauf-Dateien, Marker statt Datenbankfeld); nur auf Anweisung geschrieben.
- **Fortsetzung gescheiterter Aufgaben:** Patch und Verlauf gescheiterter Läufe werden nach 30 Tagen gelöscht; ein Neustart der Aufgabe setzt `updatedAt` und beginnt die Frist neu.
