# Deployment: manueller Nachweis

**Status: noch offen.** Docker läuft in der Entwicklungs-Sandbox nicht; `docker compose config` und den Image-Bau prüft die CI
(Job `deploy`). Der echte Start auf dem Server ist noch nicht belegt. Nach dem ersten Start auf dem Proxmox-LXC hier eintragen:

| Punkt | Ergebnis |
| --- | --- |
| Datum, Rechner (LXC-Optionen, Docker-Version) | |
| `docker compose build` ohne Fehler | |
| `docker compose up -d`: alle drei Dienste `healthy`/`running` | |
| Web-UI unter `http://<Server>:3000` erreichbar, Anmeldung mit `QUINE_WEB_PASSWORD` | |
| Live-Anzeige (WebSocket `/events`) zeigt Ereignisse | |
| Worker: Prüfung des Arbeitsverzeichnisses bestanden (Log „Sandbox-Image geprüft“) | |
| Ein Testlauf (Plan, Build, Pull Request) | |
| Sicherung der Datenbank (`sqlite3 .backup`) und Rückspielen | |
| Update (`git pull`, `build`, `up -d`) behält die Daten | |
