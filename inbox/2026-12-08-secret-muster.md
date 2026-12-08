# Offene Punkte: Secret-Muster und ignorierte Dateien (Worker)

- **Mustergrenzen:** `SECRET_PATTERNS` (`apps/worker/src/secrets.ts`) nutzt Mindestlängen (GitHub-Token ab 36 Zeichen, `sk-ant-` ab 32, `AKIA`/`ASIA` genau 20 Zeichen, privater Schlüssel nur mit mindestens 40 Base64-Zeichen dahinter). Reicht das gegen Fehlalarme in Dokumentation und Testdaten, oder sollen z. B. Beispielwerte (`AKIAIOSFODNN7EXAMPLE`) ausgenommen werden? Wer Fehlalarme hat, stellt `secrets.patterns` je Projekt auf `warn` oder `off`.
- **Standard `block` für bestehende Projekte:** Ohne Konfiguration blockiert die Mustersuche jetzt Pushes. Soll es für eine Übergangszeit `warn` sein?
- **Ignorierte Dateien in Patch und Sicherung:** Dort wird nur nach Mustern und bekannten Werten gesucht, nicht nach Dateien, die `.gitignore` ausschließt (beide benutzen `git add -A` auf einem eigenen Index, der ignorierte Dateien ohnehin auslässt). Reicht das, oder soll auch dort ein Hinweis kommen?
- **`.gitignore` aus HEAD:** Für „durch geänderte `.gitignore` freigegeben“ gilt nur die oberste `.gitignore` aus HEAD (`git ls-files -X`); verschachtelte `.gitignore`-Dateien der alten Fassung werden nicht berücksichtigt (die der Arbeitskopie schon).
- **Wiederverwendete Commits:** Für sie wird die Prüfung auf ignorierte Dateien gegen `origin/HEAD...HEAD` gemacht; ein früherer Lauf hat sie ggf. schon gepusht.
- **Server-Prüfung beim Patch-Upload:** weiter offen (siehe `2026-12-07-secret-pruefung.md`).
