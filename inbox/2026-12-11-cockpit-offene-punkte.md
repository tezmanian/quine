# Cockpit: Festlegungen und offene Punkte

Entwurf „Cockpit“ ist vom Betreiber freigegeben; Seite und Endpunkt sind umgesetzt. Begriffe nach eigener Prüfung festgelegt:

- **Freigabe:** Aufgabe in `awaiting-approval`. **Rückfrage:** `waiting-for-info` (Zahl offener Fragen aus `clarifications.openNumbers`).
- **PR bereit zum Merge:** `in-review` mit Pull Request. Ob CI grün und Review fertig sind, prüft der Server hier nicht; der Grund des Auto-Merge (`autoMerge`) steht am Eintrag.
- **Aufgegebener Lauf:** Aufgabe `failed` (nicht archiviert). Einen eigenen Zustand „aufgegeben“ gibt es nicht; `limit-paused` ist kein Abbruch.
- **Gemergt:** `done`. Es gibt keinen Merge-Zeitpunkt, es zählt `updatedAt` (`done` ist Endzustand, danach ändert sich nichts mehr; nur eine spätere Archivierung ist getrennt gespeichert). `failed`, das per `merged` nach `done` wechselt, zählt ebenfalls.
- **„Fehlgeschlagen heute“:** Aufgaben, die jetzt `failed` sind und deren `updatedAt` heute liegt. Wiederholt jemand eine Aufgabe (`retry`), fällt sie wieder heraus; die Zahl ist eine Momentaufnahme, kein Ereigniszähler.
- **Tagesgrenze:** Zeitzone des Servers (`TZ`), sonst Europe/Berlin. Die Web-UI zeigt Zeiten in der Zone des Nutzers (`quine-tz`); „heute“ im Cockpit kann davon abweichen.
- **API-Preis:** Es zählen Lauf-Einträge, deren letzte Meldung (`at`) heute liegt; ein Lauf, der über Mitternacht läuft, zählt komplett zum Tag der letzten Meldung. Läufe ohne Preis sind nicht 0, die Summe trägt `incomplete`.
- **Worker-Auslastung:** Plätze der erreichbaren Worker (Gesamtzahl, nicht nach Projekt); belegt zählt nur Jobs sichtbarer Aufgaben (mit Projektfilter nur dieses Projekts). Wer nur ein Projekt sieht, sieht also alle Plätze, aber nur die eigenen Belegungen.

Offen: Soll es für „Zuletzt gemergt“ einen echten Merge-Zeitpunkt geben (Ereignis `merged` im Server speichern)? Dann wären 24 h und „heute“ exakt.
