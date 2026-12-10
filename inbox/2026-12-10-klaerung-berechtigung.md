# Klärung im Ticket (0034 A): offene Punkte zur Berechtigung

Beim Umsetzen von Baustein A sind drei Stellen offen geblieben; die Umsetzung wählt jeweils die vorsichtige Variante:

1. **Web-UI:** „dieselbe Prüfung wie im Ticket“ ist nur teilweise möglich. Web-Benutzer haben keine Ticket-Logins in `requesters`/`approvers`. Es gilt die Rolle `member` (wie beim Freigeben eines Plans); Rolle `viewer` bekommt 403. Soll die Web-Antwort zusätzlich an die Listen gebunden werden, braucht es eine Zuordnung Benutzer ↔ Ticket-Login (Entscheidung 0017/#77).
2. **Ticket, leere Listen:** Sind `requesters` und `approvers` leer, antwortet im Ticket niemand (fail closed); bei Freigabe per Label bedeutet leer dagegen „jeder mit Label-Recht“. Die Plugin-Konfiguration des GitHub-Trackers hat dafür `requesters` und `botLogins` bekommen (kein SDK-Eingriff). Soll „leer“ im Ticket „jeder Schreibberechtigte“ heißen, bräuchte `TrackerComment` ein Feld für die Rolle des Autors (SDK).
3. **Modus `always`:** Der Server verlangt die Runde über den Prompt (`mustAsk`), kann einen gültigen Plan ohne Fragen aber nicht erzwingen (plan.json gewinnt immer, 0034/Plan). Wer harte Durchsetzung will, müsste den Plan verwerfen und neu planen lassen.
4. **Bot-Konten:** `TrackerComment` kennt kein Bot-Kennzeichen. Es gelten Logins auf `[bot]` (GitHub) und die Liste `botLogins`; Quines eigenes Konto wird am Inhalt des gesendeten Fragen-Kommentars erkannt.
