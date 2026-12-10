# Selbsttest des Sandbox-Netzes: offene Punkte

Zum Baustein „Selbsttest des Netzes der Sandbox mit Warnung in der Web-UI“.

1. **Wildcard-Hosts** (`*.npmjs.org`): Sie lassen sich nicht direkt prüfen (welcher Host?). Umgesetzt: überspringen, Ergebnis `not-checked`, in der UI „nicht geprüft“, keine Warnung. Vorschlag: Für bekannte Wildcards einen Beispiel-Host festlegen (z. B. `registry.npmjs.org` für `*.npmjs.org`) – bitte entscheiden.
2. **Hinweis „package.json vorhanden, Registry nicht erlaubt“:** Der Worker kennt beim Start keine Projekte, Server und Web kennen keine Projektdateien. Umgesetzt: Der Worker meldet nur `npmAllowed`; die Web-UI zeigt den Hinweis, sobald es Projekte gibt (allgemeiner als gewünscht, kann bei Nicht-Node-Projekten stören). Vorschlag: den Hinweis an `sandbox.setupCommand` des Projekts koppeln (nur wenn der Befehl `pnpm`/`npm` nennt) oder den Worker je Job melden lassen, ob eine `package.json` im Klon liegt.
3. **Rückkanal des Knopfes:** Der Server hat keinen Weg zum Worker. „Netz jetzt prüfen“ wirkt über die Antwort von `POST /worker/settings`, also mit bis zu 60 s Verzögerung; der Server hält die Anforderung nur im Arbeitsspeicher (nach Neustart weg). Die Seite zeigt das Ergebnis erst nach dem nächsten Neuladen bzw. dem Auffrischen alle 60 s.
4. **Docker-Image braucht `node`:** Das Prüfskript läuft mit `node -e` im Sandbox-Image (Basis `node:22-bookworm-slim`, vorhanden). Ein eigenes Image ohne Node meldet „Prüfskript fehlgeschlagen“ (Gesamtfehler, keine Host-Gründe). Rückfall auf Bash `/dev/tcp` ist nicht umgesetzt.
5. **Nur `CONNECT`, kein anschließendes `HEAD`:** Ein `200` auf `CONNECT host:443` zeigt, dass der Proxy den Host freigibt, die Adresse öffentlich ist und die TCP-Verbindung steht. Eine TLS-/HTTP-Prüfung dahinter entfällt.
6. **Uhrzeit:** Die Anforderung des Knopfes trägt die Zeit des Servers, das Ergebnis die des Workers; jede Anforderung wird je Worker nur einmal beachtet, damit eine Abweichung keine Schleife auslöst.
7. **Server und Worker gemeinsam aktualisieren:** Das neue Feld steht im strikten Schema; ein neuer Worker an einem alten Server wird mit 400 abgelehnt (in `SPEC.md` vermerkt).
