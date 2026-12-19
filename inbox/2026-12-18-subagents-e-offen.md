# Subagents Baustein E (Entscheidung 0049), Teil 1: offene Punkte

Teil 1 = Härtung, Rollenprüfung, Obergrenze 4, Freigabe fail closed. Web, Texte de/en und Web-Doku (Schritt 8 des Plans) kommen in ein eigenes Folge-Ticket.

## 1. Rangfolge der Einstellungsquellen (unbelegt, blockiert die Freigabe)

`--setting-sources project` lädt `.claude/settings.json` des Arbeitsbaums (PR-Branch). Deren `env` und `disableAllHooks` könnten Obergrenze, Tiefe und Hooks aushebeln. Das Plugin setzt deshalb bei aktiven Subagents im einen `--settings` feste Werte (`disableAllHooks: false`, `env` mit `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`) und gibt dieselben Werte in die Prozess-Umgebung. Die Tests belegen nur, was das Plugin übergibt. **Annahme, nicht gemessen:** CLI 2.1.330 behandelt `--settings` vor `.claude/settings.json`. Messung (Betreiber, mit Token): Projektdatei mit `disableAllHooks: true` und `env`-Grenzen 99/9, Lauf mit `Agent`-Aufrufen; Eintrag „Baustein E: belegt“ in `plugins/agent-claude-code/VERIFIED.md`.

**Rückfall, falls die Messung widerspricht:** Projekt-Einstellungen wie `.claude/agents` ausblenden (verschieben und zurücklegen). Nachteil: alle übrigen Projekteinstellungen entfielen für den Lauf.

## 2. Freigabe

`capabilities.subagents` (`quine-plugin.json`) und `SUBAGENTS_ENABLED` (`src/adapter.ts`) bleiben `false`. `test/plugin.test.ts` verlangt, dass beide übereinstimmen und nur mit einem Abschnitt „Baustein E: belegt“ samt CLI-Version in `VERIFIED.md` auf `true` stehen. Das Umlegen ist ein eigener, belegter Schritt (Betreiber).

## 3. Altwerte 5–8 für `maxSubagents`

Die Obergrenze sinkt von 8 auf 4 (Entscheidung, Abschnitt 4, Offener Punkt 2, Annahme). Gespeicherte Werte über 4 werden beim Laden der Agentendateien und beim claim geklemmt, nicht abgelehnt; nur das Schreiben prüft streng. Der Import älterer Exportdateien klemmt ebenso (statt den Agenten als „Ungültiger Agent in der Datei“ zu verwerfen); `subagents: on` bei einer Rolle ohne Subagents wird dort zu `off`. Die Web-Oberfläche (`apps/web`) validiert noch 1–8 und sagt „1 bis 8“ (`messages/de/agents.json`); das gehört zum Folge-Ticket (Web). Bis dahin lehnt der Server 5–8 beim Speichern mit 400 ab.

## 4. Rollen

`SUBAGENT_ROLES` = Planer, Plan-Kritiker, Reviewer (Entscheidung: „auf Antrag“, Standard aus, nicht für die Umsetzung). Der Beantworter (`answerer`) steht nicht in der Entscheidung und bleibt ausgeschlossen. Gespeichertes `on` bei einer anderen Rolle (z. B. ci-fixer, der auf den Umsetzungs-Agenten ausweicht) wird im claim zu `off`; der Worker prüft die Rolle nochmals.

## 5. Weitere Schicht (nicht Teil des Plans)

Im Container läuft alles unter demselben Benutzer; ein Agent mit Bash könnte `.claude/settings.json` während des Laufs ändern. Ob die CLI Änderungen zur Laufzeit übernimmt, ist nicht belegt. Zusätzliche Prüfung vor dem Start (Lauf verweigern bei `disableAllHooks`/`env`-Schlüsseln in der Projektdatei) wäre möglich; nur auf Wunsch.

## 6. Last

`worker.concurrency × (1 + maxSubagents)` Prozesse im Worst Case: Hinweis im Web-Text und in der Doku mit dem Web-Ticket.
