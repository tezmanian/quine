# Vorschlag: Speicher der Handarchivierung in der Datenbank

Das Archivieren/Zurückholen von Hand liegt in `<dataDir>/task-archive.json` (`TaskArchiveStore`, `{ [taskId]: { state: archived|restored, at, by } }`), weil `Task` und `StorageProvider` im `plugin-sdk` liegen und dort nichts geändert werden darf. Nachteile wie bei der Pause (`2026-12-10-aufgabenpause-speicher.md`): nicht in der DB-Transaktion (ein Job kann direkt nach dem Archivieren starten; die Aufgabe bleibt dann archiviert und wird weiter bearbeitet), Sicherung muss die Datei mitnehmen, der Export nimmt sie nicht mit. Es gibt keinen `jobs.list`; „laufender Job“ wird daher über Aufgabenstatus und Läufe (`queued`/`running`) geprüft.

Saubere Variante (braucht SDK-Entscheidung): Spalten `archived_at`/`archived_by`/`restored_at` an `tasks` in `storage-*` samt Migration, `Task.archive?` im SDK, Prüfung „kein laufender Job“ in derselben Transaktion, Export nimmt es mit. Soll das ein eigener Baustein werden?
