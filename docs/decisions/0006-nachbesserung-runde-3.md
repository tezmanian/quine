# Entscheidung 0006: Auslegungen aus der Nachbesserung von Runde 3

Stand: 2026-12-06 · freigegeben durch den Betreiber. Antwort auf `inbox/2026-12-06-server-nachbesserung-0005.md`.

1. **Lauf → Job und 2. Token bei Ereignissen:** Beides wird zusammen gelöst, ohne SDK-Änderung. Der Worker schickt bei `POST /worker/runs/:id/events` **immer** die Header `X-Quine-Job-Id` und `X-Quine-Lock-Token` mit. Der Server prüft beides über `jobs.extend` (Herzschlag mit dem Token des Workers, nicht mit dem selbst gelesenen). Passt der Token nicht, antwortet er 409 und der Worker bricht den Lauf ab. Fehlen die Header, antwortet er 400. Damit entfallen `?jobId=` und der Zwischenspeicher `Lauf → Job` als Voraussetzung für Korrektheit. Umsetzung zusammen mit dem Worker in Runde 6 (siehe `prompts/06-worker.md`), weil erst dann ein echter Aufrufer existiert.
3. **`?access_token=` bei `/events`:** Für Phase 1 akzeptiert. In Runde 8 ersetzt die UI das durch ein kurzlebiges Ticket (`POST /api/events-ticket`, 60 Sekunden gültig, einmal nutzbar); danach entfällt der Parameter.

**Kleinere Festlegungen:** `blockedBy` nur für `cancelled`/`failed`, Schwärzen bekannter Secrets in `server.error` mit erster Zeile und höchstens 300 Zeichen, Herzschlag nie kürzer als die bisherige Frist: bestätigt.
