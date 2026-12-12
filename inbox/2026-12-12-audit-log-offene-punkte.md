# Audit-Log: offene Punkte

Zur Umsetzung des Audit-Logs (SPEC.md, Abschnitt „Audit-Log“). Bitte bestätigen oder korrigieren.

1. **Wege, die es noch nicht gibt:** `pr.merge` (Merge von Hand durch einen Maintainer), `agents.configure` und `secrets.write` haben im Server noch keine eigene Route (`reserved` in `roles.ts`). Der Merge durch den Server (Auto-Merge) steht als `pr.merge` mit Akteur `system` im Log. Die Agenten-Routen laufen über `settings.manage` und stehen als `agent.*`. Sobald Geheimnis-Routen (Entscheidung 0037) existieren, brauchen sie einen Eintrag in `AUDIT_ACTIONS` (`audit-log.test.ts` erinnert daran); Werte stehen nie im Log.
2. **Lesezugriffe** werden nie protokolliert (angenommen). Auch nicht: Worker-API unter `/worker` (Claim, Events, Heartbeat; zu viel Rauschen), Anmeldung und Abmeldung.
3. **Abgewiesene Versuche** (403/404) werden als `denied` protokolliert (angenommen). Ein 404 kann auch „gibt es nicht“ heißen; ein Fehler 4xx/5xx sonst ist `failed`.
4. **Speicherort:** Dateien im Datenordner (`audit/JJJJ-MM-TT.jsonl`), weil das Storage-/SDK-Schema nicht geändert werden darf. Abfragen über viele Tage sind langsamer als SQL (der Zeitraum begrenzt die gelesenen Dateien). Wenn eine Datenbanktabelle gewünscht ist, braucht es einen Vorschlag für das SDK (`packages/plugin-sdk`).
5. **Automatische Aktionen:** Erfasst sind Auto-Merge und das Fortsetzen einer Pause nach Entfernen des Labels `quine:pause`. Nicht erfasst: Abbrüche durch den Scheduler und die Aufbewahrungsläufe (kein Eingriff in Daten von Menschen, nur Aufräumen).
6. **Export** (Entscheidung 0024) enthält das Audit-Log nicht (Vorgabe der Freigabe).
7. **CSV-Export im Speicher:** höchstens 50 000 Zeilen werden gesammelt, nicht gestreamt; das hält den Server klein genug. Bei Bedarf auf Streaming umstellen.
