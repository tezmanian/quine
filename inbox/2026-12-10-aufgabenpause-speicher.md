# Vorschlag: Speicher der Aufgabenpause in der Datenbank

Die Pause einzelner Aufgaben liegt in `<dataDir>/task-pause.json` (`TaskPauseStore`, `{ [taskId]: { at, by, via } }`), weil `Task`, `TaskStatus` und `StorageProvider` im `plugin-sdk` liegen und dort nichts geändert werden darf. Nachteile: Die Datei ist nicht Teil der DB-Transaktion, und Sicherung/Wiederherstellung müssen sie mitnehmen. Der Export (`transfer/`) nimmt die Pause bewusst nicht mit: Importierte Aufgaben sind nicht pausiert; Einträge zu gelöschten Aufgaben räumt der Server beim Start auf.

Saubere Variante (braucht SDK-Änderung, also Entscheidung): Spalte `paused_at`/`paused_by`/`paused_via` an `tasks` (oder Tabelle `task_pauses`) in `storage-sqlite`/`storage-*` samt Migration, `Task.paused?: { at; by; via }` im SDK, `Scheduler`/`claim` lesen es dann in derselben Transaktion (kein Zeitfenster zwischen Wahl und Vergabe), und der Export nimmt es mit. Soll das ein eigener Baustein werden?

Zusätzlich: `FactoryEvent` hat kein Ereignis für Änderungen der Pause (`task.updated`); die Web-UI zieht nach der Aktion nach (Neuladen), nicht live. Ein neues Ereignis bräuchte ebenfalls das SDK.

Zu `inbox/2026-12-09-pausiert-seit-von.md`: Für **Aufgaben** ist „pausiert seit … von …“ gelöst (`TaskView.paused { at, by }`); für **Projekte** bleibt die Frage offen.
