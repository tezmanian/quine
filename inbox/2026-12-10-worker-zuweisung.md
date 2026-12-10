# Worker einem Projekt zuweisen: Annahmen und offene Fragen

Umgesetzt: Einstellung `workers.allowed` (siehe SPEC.md, ARCHITECTURE.md). Annahmen, die ich getroffen habe:

1. **10 min vs. 5 min:** Der Hinweis „Kein zugewiesener Worker erreichbar“ nutzt 10 Minuten (`WORKER_ASSIGN_STALE_MS`, wie in der Aufgabe), die Seite „Worker“ weiter 5 Minuten (`WORKER_UNREACHABLE_MS`). Zwei Schwellen können verwirren. Frage: auf 10 min vereinheitlichen oder so lassen?
2. **Alter Worker ohne `workerId`:** Er bekommt nur Projekte mit leerer Liste. Beim Rolling-Update bekommen solche Worker kurz weniger Jobs. Frage: Soll ein Worker ohne Kennung stattdessen alles bekommen (weniger streng, aber Zuweisung wäre umgehbar)?
3. **Wartezeit beim Zurückstellen:** Fällige Jobs für einen nicht erlaubten Worker werden um 5 s zurückgestellt (fest im Code, `FOREIGN_JOB_DELAY_MS`), nicht um `QUINE_RESUME_DELAY_MS`. Bei vielen solchen Jobs und häufigem Abholen entsteht etwas Schreiblast; bei einem erlaubten Worker kann sich ein Job um bis zu 5 s verzögern (auch dann, wenn ein anderer Worker zuerst abholt; im Test „zwei zugewiesene Projekte“ muss w1 deshalb 5,4 s warten). Frage: konfigurierbar machen?
4. **Zufallskennungen:** Ohne `QUINE_WORKER_ID` ändert sich die Kennung bei jedem Start; Zuweisungen laufen dann ins Leere, die UI warnt auf der Seite „Worker“. `QUINE_WORKER_ID` wird ab #220 per Compose durchgereicht. Frage: feste Kennungen in `deploy/` vorgeben?
5. **Fehlalarm nach Serverneustart:** Meldungen liegen nur im Arbeitsspeicher; bis zur nächsten Meldung (höchstens 60 s) zeigt der Hinweis kurz „nicht erreichbar“. Die Vergabe ist nicht betroffen.
6. **Entscheidung:** Ein Eintrag unter `docs/decisions` wurde nicht geschrieben (nur auf Anweisung).
