# requesters: offene Punkte

1. Das Label kann von Berechtigten auch nachträglich entfernt und von anderen neu gesetzt werden; es gilt immer das jüngste `added`-Ereignis.
2. Abgewiesene Issues verursachen bei jedem vollen Abgleich (alle 30 Minuten) einen `listLabelEvents`-Aufruf je Issue. Bei vielen abgewiesenen Issues könnte man das Ergebnis zwischenspeichern.
3. Der Marker `denied-intake` trägt in `task=` die `externalId`, weil es noch keine Aufgabe gibt; Export und Import nehmen diese Schlüssel nicht mit (gewollt).
4. Mit der Benutzerverwaltung (Entscheidung 0017) soll die Liste an Rollen gekoppelt werden.
5. Ein Tracker ohne `listLabelEvents` mit gesetzter Liste nimmt nichts an; ein Kommentar ist mangels Login nicht möglich, nur eine einmalige Fehlermeldung.
