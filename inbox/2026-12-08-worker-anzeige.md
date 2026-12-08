# Einstellungen: Anzeige aller Worker: offene Punkte

Stand: 2026-12-08. Umgesetzt ist Punkt 1 aus `2026-12-07-einstellungen-offene-punkte.md`. Annahmen zum Bestätigen:

1. **Grenze „nicht erreichbar“ fest bei 5 Minuten** (`WORKER_UNREACHABLE_MS`), nicht einstellbar. Soll sie ins Register der Einstellungen?
2. **Aufbewahrung der Meldungen 1 Stunde** (vorher 10 Minuten), damit „nicht erreichbar“ sichtbar bleibt. Jeder Prozess hat eine zufällige Kennung; bei häufigen Neustarts füllt sich die Liste mit toten Workern, es gibt keine Löschfunktion. Soll die Anzeige begrenzt werden (z. B. tote Worker nach 15 Minuten ausblenden)?
3. **Laufende Jobs meldet der Worker selbst** (`jobs` in `POST /worker/settings`), weil der Server Jobs keinem Worker zuordnet. Sie sind nur so aktuell wie die letzte Meldung (60 s und vor jedem `claim`); kurze Jobs können fehlen oder noch erscheinen. Alternative: der Server speichert beim `claim` den Worker am Job (größere Änderung).
4. **Meldungen gehen beim Neustart des Servers verloren:** bis sich die Worker wieder melden, ist die Liste leer. Persistieren wäre möglich, ist hier nicht Teil der Aufgabe.
5. **`resolve()` nimmt nur erreichbare Worker:** Ist kein Worker erreichbar, fällt die Quelle „wirksam beim Worker“ auf „Standard“ zurück (bisher blieb der Wert bis zu 10 Minuten stehen).
6. **Ursache der Unerreichbarkeit** (Absturz, hängende Ereignisschleife, Netzproblem) ist nicht erkennbar.
