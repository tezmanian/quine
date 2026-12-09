# Info-Ereignis für „Rückmeldung an den Tracker funktioniert wieder“

**Frage/Vorschlag:** `server.error` hat keine Stufe, und `packages/plugin-sdk/src/index.ts` darf ich nicht ändern. Die Info „Rückmeldung an den Tracker funktioniert wieder“ (und „Abfrage des Trackers funktioniert wieder“) geht deshalb nur über `deps.log.info` ins Log, nicht in die UI (`ServerErrorBanner`).

**Vorschlag:** Im SDK ein Ereignis `server.info` (`{ type: "server.info", message, source, at }`) ergänzen und im `ServerErrorBanner` bzw. einer Anzeige entsprechend darstellen. Danach `Intake` die Info als Ereignis senden lassen.
