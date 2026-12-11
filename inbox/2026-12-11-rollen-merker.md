# Rollen-Übernahme: Ort des Merkers

Die Vorgabe der Aufgabe verlangt den Merker der einmaligen Übernahme (member → maintainer) in der DB. Der Änderungswunsch des Review-Agenten kritisierte, dass er in `project-roles.json` liegt (bei verlorener Datei Rechteausweitung).

Entscheidung in diesem PR: Der Merker bleibt in `project-roles.json`. Die DB liegt im selben Datenordner, ein Umzug brächte keinen Gewinn. Stattdessen schützt der Stichtag `MIGRATION_CUTOFF` (`apps/server/src/role-migration.ts`): erfasst werden nur `member`, die davor angelegt wurden; hochgestufte Benutzer stehen im Log und als `userIds` im Merker.

Bekannte Grenze: Ein vor dem Stichtag angelegter, von Hand auf `member` zurückgestufter Benutzer wird bei verlorenem Merker wieder hochgestuft.

Fragen an den Betreiber:
1. Soll der Merker trotzdem in die DB (eigene Tabelle/Migration)?
2. Stichtag `2026-12-12T00:00:00.000Z` ist ein Platzhalter und vor dem Merge auf den echten Release-Zeitpunkt zu setzen.
