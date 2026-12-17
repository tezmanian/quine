# Feste Regeln

1. **Abo statt API-Key.** Agents laufen als offizielle, unveränderte CLIs (`claude`, `codex`, ACP-Agents) als Kindprozess. Die Factory speichert keine Zugangsdaten der Anbieter.
2. **Alles Austauschbare ist ein Plugin.** Erweiterungspunkte und Interfaces stehen in `packages/plugin-sdk/src/index.ts`. Diese Datei wird ohne menschliche Freigabe nicht geändert.
3. **Erst Nachweise, dann Code.** Analysen erzeugen `EvidenceRecord`s (Konfidenz, Abdeckung, Grenzen). Der Server speichert sie im Evidence-Store (Abschnitt „Nachweise“), geschwärzt und mit Limits.
4. **Clean Room als Standard.** Tiefe Analyse nur für eigene Software, je Projekt freigeschaltet.
5. **Mensch an den Toren.** Plan-Freigabe (außer Autopilot) und Merge immer durch einen Menschen.
6. **Nur der Server schreibt in die Datenbank.** Worker melden Ergebnisse über die API.
