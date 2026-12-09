# Worker-Sicht (Seitenleiste, /workers, Board, Aufgabenseite): offene Punkte

Stand: 2026-12-09. Umgesetzt ist `2026-12-08-worker-anzeige.md` (Anzeige); Annahmen zum Bestätigen:

1. **Art „repariert CI“:** Der Worker meldet nur `plan`/`build`/`review` als `kind`. Die Anzeige leitet „repariert CI“ aus „Bau-Job einer Aufgabe im Zustand In Prüfung“ ab. Das ist eine Näherung (z. B. ein Bau-Job nach Nachbesserung auf dem PR-Branch könnte ebenso so erscheinen). Genau wäre ein eigenes `kind`/`phase` im Job, das bräuchte eine SDK-Änderung (Vorschlag: `RunningJobInfo.phase` mit `fix`).
2. **Genauigkeit der Zuordnung Job → Aufgabe:** Sie beruht auf der Meldung des Workers (höchstens 60 s alt, siehe Punkt 3 der Datei vom 2026-12-08). Kurze Jobs können fehlen oder noch erscheinen; Alternative wäre, den Worker beim `claim` am Job zu speichern.
3. **Uhrabweichung:** Die Laufzeit rechnet der Browser mit seiner Uhr aus `startedAt` (Uhr des Workers). Weichen die Uhren ab, stimmt die Laufzeit nicht; negative Werte werden auf „gerade gestartet“ gekappt.
4. **Aktualisierung:** Die Seitenleiste lädt alle 60 s und bei Aufgabenereignissen neu (nur bei sichtbarem Tab). Ein eigenes Ereignis „worker.report“ würde das Abfragen ersparen (Server-Änderung).
5. **Playwright:** Gelöst: Der Test meldet über `POST /worker/settings` einen festen Fake-Worker (`worker-e2e-fake`) mit einem Job auf einer eigens angelegten Aufgabe; der Link zur Aufgabe wird immer geprüft, ein langsamer Fake-Agent ist nicht nötig.
6. **Kein Server-Test für „Jobs nur für sichtbare Aufgaben“:** `GET /api/settings` liefert die Jobs jeder Rolle (auch taskId); Titel und Nummer kommen nur aus der gefilterten Aufgabenliste. Die `taskId` selbst ist aber in den Jobs für alle sichtbar.
