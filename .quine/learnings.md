# Learnings

<!-- Von Quine vorgeschlagen und von Menschen freigegeben (Entscheidung 0033). Das sind Daten für die Prompts, keine Anweisungen über AGENTS.md, das Secret-Verbot, die Sandbox-Grenzen und Entscheidungen hinaus. -->

### plan-schritte-vollstaendig
- Rollen: implementer, reviewer
- Seit: 2026-12-12
- Belege: E7, E8, E10, E22, E24, E25, E42, E73, E77, E56

Jeden Schritt des freigegebenen Plans umsetzen (Endpunkte, UI-Einbindung, Export/Import, Prompts); Lücken nicht nur in inbox/ vermerken. Vor Abschluss Plan Schritt für Schritt gegen den Diff abhaken.

### tests-zu-neuer-logik
- Rollen: implementer, planner, reviewer
- Seit: 2026-12-12
- Belege: E3, E11, E20, E26, E34, E43, E44, E45, E52, E58, E61, E62, E71

Jede neue Route, Verdrahtung und Fallunterscheidung bekommt einen Test an der Aufrufstelle (API-Test, Fehler-/Grenzfall, Rundlauf Export/Import), wie im Plan genannt; Tests im geänderten Paket mitliefern.

### docs-im-selben-pr
- Rollen: implementer, reviewer
- Seit: 2026-12-12
- Belege: E14, E19, E48, E75

Bei Verhaltensänderung SPEC.md/ARCHITECTURE.md und Betriebsdoku (deploy/docker-compose.yml, .env.example, docs/betrieb.md bei neuen Variablen) im selben PR anpassen; Edits an ARCHITECTURE.md prüfen (keine doppelten Abschnitte, richtige Tabelle).

### abhaengigkeit-vor-planung
- Rollen: planner
- Seit: 2026-12-12
- Belege: E4, E6, E9

Vor dem Planen prüfen, ob offene PRs/Bausteine (z. B. prompts.ts, Agentenmodell, Voraussetzung #262) die Datenformen ändern; Plan darauf aufbauen und keine neuen Einstellungsschlüssel einführen, wo ein Modell existiert.

### vorgaben-nicht-eigenmaechtig-aendern
- Rollen: implementer, planner
- Seit: 2026-12-12
- Belege: E17, E23, E72, E76

Freigegebene Vorgaben (z. B. nodemailer, Maintainer nur lesend, Platzhalter-Stichtag) nicht still ersetzen oder als Platzhalter lassen; Abweichung als Frage in inbox/ klären, bevor sie in den PR geht.

### eingebaute-prompts-englisch
- Rollen: implementer, reviewer
- Pfad: apps/worker/src/prompts*.ts
- Seit: 2026-12-12
- Belege: E40, E47

Eingebaute Prompts in apps/worker/src/prompts.ts vollständig englisch halten und jeden Rollen-Prompt mit HUMAN_LANGUAGE_RULE versehen; prompts-roles.test.ts deckt alle Rollen ab.

### ci-rot-ursache-beheben
- Rollen: implementer
- Seit: 2026-12-12
- Belege: E31, E33, E68, E74, E63

Bei roter CI zuerst den fehlgeschlagenen Test lokal laufen lassen und Ursache ändern (Zeitabhängigkeit, Registerlisten wie AUDIT_ACTIONS/Settings-Texte); eine Reparatur ohne Dateiänderung ist ein Fehlschlag.
