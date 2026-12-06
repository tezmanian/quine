# Entscheidung 0014: Antworten auf die offenen Fragen aus Runde 8 (Web-UI)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-web-offene-fragen.md`. Diese Datei ist die Freigabe für die genannte Änderung an `packages/plugin-sdk`.

1. **Smoke-Test:** Läuft in der CI (Job `e2e`, Linux, Chromium) grün: Projekt anlegen, Aufgabe senden, Plan freigeben, Live-Log, `in-review`.
2. **Keine Anmeldung in der Web-UI:** Für Phase 1 akzeptiert, weil sie nur auf `127.0.0.1` lauscht. Wird `QUINE_WEB_HOST` auf etwas anderes gesetzt, startet die Web-UI nur mit gesetztem `QUINE_WEB_PASSWORD` (einfache Anmeldung mit Sitzungs-Cookie, Runde 9). Eine richtige Benutzerverwaltung ist eine eigene Entscheidung.
3. **`GET /api/plugins` mit `configSchema` und `secrets: [{ name, set }]`, `QUINE_RUN_LOG_MAX_BYTES`:** Bestätigt.
4. **Änderungswünsche im Text der Aufgabe:** Für Phase 1 akzeptiert. Ein eigenes Feld für Kommentare an der Aufgabe kommt mit der Ticket-Annahme in Phase 2, weil dort auch Kommentare aus dem Ticketsystem dazukommen.
5. **`/events` ohne UI-Token lokal offen, Ursprung geprüft:** Bestätigt.
6. **shadcn/ui von Hand, `<select>` des Browsers:** Bestätigt.
7. und 8. **Zähler und Zeit je Ereignis (SDK-Änderung):** `run.event` bekommt `seq` (fortlaufend je Lauf, ab 1, vom Server vergeben) und `at` (Zeit beim Server). Der Server vergibt beides beim Annehmen, schreibt es in den Verlauf und schickt es über den WebSocket. Die UI führt Verlauf und Live-Ereignisse über `seq` zusammen und zeigt die Uhrzeit. Umsetzung in Runde 9.
9. **`QUINE_SERVER_PUBLIC_URL` und `QUINE_WEB_ORIGIN`:** Bestätigt; gehört in die Installationsanleitung (Runde 9).
