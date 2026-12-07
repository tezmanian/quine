# Offene Punkte: Deployment (Entscheidung 0017, Punkt 1)

1. **Image für die Prüfung des Arbeitsverzeichnisses:** Umgesetzt als Erweiterung der Start-Probe (`checkImageVersion`): Sie nutzt die Prüf-Sandbox mit dem Sandbox-Image, kein eigenes Test-Image. Folge: Die Prüfung läuft nur mit `QUINE_CHECK_IMAGE_VERSION=1` und wenn das Agent-Plugin eine `imageVersion` kennt. Reicht das?
2. **Docker-GID:** `DOCKER_GID` ist Pflicht in `deploy/.env` (`stat -c %g /var/run/docker.sock`). Alternative: ein Skript, das die `.env` ergänzt?
3. **Port von `/events`:** Standard 3001 (`QUINE_SERVER_PORT`), muss zu `QUINE_SERVER_PUBLIC_URL` passen. Hinter einem Reverse-Proxy entfällt die `ports`-Zeile des Servers; in der Anleitung beschrieben, nicht getestet.
4. **Image-Bau ungetestet:** Docker läuft in der Sandbox nicht. Stolpersteine: `pnpm install --prod` nach dem Build (better-sqlite3 wird neu gebaut, Build-Werkzeuge stecken in der Build-Stufe, nicht in der Laufzeit-Stufe), Docker-CLI aus `docker:27-cli`. Die CI zeigt es.
5. **Unprivilegierter LXC:** UID-Verschiebung für das Arbeitsverzeichnis ist in `docs/betrieb.md` beschrieben, aber nicht auf echter Hardware geprüft.
