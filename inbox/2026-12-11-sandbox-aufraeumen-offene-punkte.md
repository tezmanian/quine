# Sandboxes aufräumen und Platz melden: offene Punkte

- **Bezug zu #299** (Datenordner/Heartbeat) ist im Repo nicht auffindbar. Der Platzbericht hängt am bestehenden `POST /worker/settings` (Feld `disk`: `entries`, `accepting`, `minFreePercent`). Falls #299 eine andere Form vorsieht, muss der Bericht angepasst werden. Bitte klären.
- **Mehrere Worker auf demselben Docker-Host oder `data/`-Ordner:** `list()` sieht auch Sandboxes anderer Worker; der Janitor (wie der Startlauf) würde sie nach 10 min Mindestalter als Waisen entfernen. Vorerst gilt „ein Worker je Docker-Rechner“. Abhilfe wäre eine Worker-Kennung als Container-Label oder Namenspräfix (Änderung am Sandbox-Plugin und Interface; SDK-Änderung nur auf Anweisung).
- **Mindestalter:** Die Zeit einer Sandbox kommt aus der UUID v7 ihrer ID. Eine ID ohne v7 gilt als alt.
- **Platzgrenze stoppt den Worker:** Wird nie wieder Platz frei, bleiben Jobs in der Queue. Die Web-UI warnt (Seite „Worker“ und „Braucht dich“); der Janitor räumt weiter auf. Ob zusätzlich ein Server-Alarm nötig ist, ist offen.
- **Remote-Docker / Spezialdateisysteme:** `DockerRootDir` wird nur gemessen, wenn der Pfad lokal existiert; sonst fehlt der Ort im Bericht. Nicht messbar = Jobs werden angenommen.
- **Ordner der Klone (`data/sandboxes`)** liegt meist im selben Dateisystem wie `data/`; der Bericht heißt dafür `data`.
