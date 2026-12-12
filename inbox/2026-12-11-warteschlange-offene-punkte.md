# Warteschlange: offene Punkte

- **Globale Pause:** Im Repo gibt es dafür keine Einstellung (nur `project.paused` und die Aufgabenpause); der Grund „global pausiert“ ist deshalb nicht umgesetzt. Frage: Soll es sie geben? Dann kommt ein Code in `apps/server/src/wait-reason.ts` dazu. Die Betriebszeit ist umgesetzt (`schedule.*`, Code `outside-hours`).
- **„Limit des Agenten bis …“:** Der Server kann Jobs nicht auflisten (`StorageProvider.jobs` hat kein `list`), und `runAfter` steht nur im Job. `WorkerService` merkt sich den Zeitpunkt deshalb im Arbeitsspeicher; nach einem Neustart zeigt die Oberfläche das Limit ohne Zeit. Vorschlag für das SDK: `jobs.list({ status, kind })` oder `runAfter` am Lauf.
- **„Belegt durch …“** stammt aus den Meldungen der Worker (bis zu einer Minute alt); der Server ordnet Jobs keinem Worker zu.
