# Zerlegung: Annahme der Teil-Tickets

Stand: Umgesetzt ist „Systemannahme“: Teil-Tickets, die der Server selbst angelegt und gemerkt hat, umgehen den Setzer-Check (`requesters`, Konten). Die Freigabe der Zerlegung (`plan.approve`) ersetzt die Annahme (Entscheidung 0040 Abschnitt 4).

Offene Frage: Soll stattdessen der Freigebende zusätzlich das Recht `task.create` (bzw. Eintrag in `requesters`) haben müssen? Dann würde die Zerlegung bei fehlendem Recht abgewiesen, statt Teile anzulegen, die eine Person ohne Annahmerecht indirekt ausgelöst hat.

- Vorteil der Alternative: `requesters` lässt sich nicht über die Freigabe eines Plans umgehen.
- Nachteil: zusätzliche Prüfung beim Freigeben, Freigabe mit Teilrechten wird komplizierter.

Bitte entscheiden; die Entscheidung 0040 bleibt unverändert, bis eine Anweisung vorliegt.
