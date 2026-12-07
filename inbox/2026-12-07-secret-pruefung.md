# Offene Punkte: Prüfung auf bekannte Secrets (Worker)

- **Andere Kodierungen:** Erkannt werden nur die Formen aus `secretsOf` (Wert, letztes Wort, Base64-Inhalt, Teil nach dem Doppelpunkt). Zerstückelte, hex-, URL- oder selbst Base64-kodierte Secrets (Base64 des Tokens allein, je nach Ausrichtung drei Varianten) rutschen durch. Sollen wir Hex, URL-Kodierung und die Base64-Varianten ergänzen?
- **Secrets aus `.env`-Dateien des Projekts:** Der Worker kennt nur seine eigenen Secrets. Werte aus `.env` im Repo des Projekts sind unbekannt. Reicht das, oder soll eine Muster-Suche (z. B. `ghp_…`, `sk-ant-…`) dazukommen?
- **Werte unter 8 Zeichen:** werden ignoriert und einmal je Name gewarnt. Ist 8 die richtige Grenze, oder soll ein zu kurzes Secret den Start des Workers verhindern?
- **Plugin-Secrets des Servers:** Der Server hat eine eigene Schwärzungsliste für Meldungen. Braucht er für den Patch-Upload (Server nimmt Patches an) eine eigene Prüfung, oder reicht die des Workers?
- **Zwischensicherungen (`snapshot.ts`):** Sie prüfen weiter nur `secretsOf` der Git-Zugangsdaten und pushen nach `quine-wip/*`. Dort würde ein Agent-Token auf GitHub landen. Gehört in einen eigenen Baustein, der `Snapshotter` ebenfalls die vollständige Liste gibt; hier nicht geändert (außerhalb des Scopes).
- **Binärdateien:** `git diff --binary` komprimiert Binärdateien; deshalb prüft der Worker zusätzlich den Rohinhalt (`--text`). Das verdoppelt das Lesen großer Diffs (Grenze 256 MB beim Push).
