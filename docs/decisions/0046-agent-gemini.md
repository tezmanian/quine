# Entscheidung 0046: Agent-Plugin für die Gemini CLI

Stand: 2026-12-14 · **freigegeben durch den Betreiber (16.12.2026, 15:52); die offenen Punkte gelten mit den Annahmen dieses Entwurfs.** Anlass: Ticket „Neues Plugin plugins/agent-gemini: Gemini CLI“, der dritte Agent neben `agent-claude-code` und `agent-codex`. Umgesetzt wird erst nach der Freigabe; bis dahin ohne Label `quine`. Dieser Entwurf enthält keinen Code.

## Ausgangslage

- Es gibt zwei Agent-Plugins: `plugins/agent-claude-code` und `plugins/agent-codex`, jeweils mit Adapter, Tests und `VERIFIED.md`.
- Agenten werden nach 0036 konfiguriert; Geheimnisse liegen im Tresor (0037).
- Die Gemini CLI kann sich über ein Google-Konto oder über einen API-Schlüssel anmelden. Ob die Konto-Anmeldung im Headless-Betrieb (Worker, Sandbox ohne Browser) funktioniert, ist vor dem Bau an der CLI zu prüfen und hier **nicht gesichert**.
- Das Interface in `packages/plugin-sdk` reicht nach heutigem Stand für einen weiteren Agenten; falls nicht, kommt ein Vorschlag in `inbox/` (das SDK wird nicht angefasst).

## Entscheidung

### 1. Plugin

`plugins/agent-gemini` wird als Adapter nach dem Muster von `agent-claude-code` gebaut: CLI als Prozess starten, Ausgabe in die Ereignisse des SDK übersetzen, Abbruch und Zeitlimit wie bei den anderen Agents.

### 2. Anmeldung

- Bevorzugt: Anmeldung über das Google-Konto statt API-Schlüssel, soweit die Gemini CLI das headless kann (zwischengespeicherte Anmeldedaten im Home des Workers bzw. der Sandbox).
- Sonst: API-Schlüssel als Geheimnis aus dem Tresor (0037), nie in Code, Tests, Logs oder Commits.
- Welcher Weg gilt, wird beim Bau an der CLI geprüft und in `VERIFIED.md` festgehalten.

### 3. Einstellungen

Einstellungen des Plugins mit Texten (Label, Beschreibung, Optionen) in `apps/web/src/messages/{de,en}/settings.json`, Fixture der erwarteten Schlüssel unter `apps/server/test/fixtures/settings/`.

## Bausteine

- **A** (plugin): Adapter, Tests (vitest) und `VERIFIED.md` wie bei den anderen Agents.
- **B** (server, web): Einstellungen mit Texten de/en, Eintrag in der Agentenauswahl.
- **C** (docs): `SPEC.md`/`ARCHITECTURE.md` und Betreiber-Doku (Anmeldung einrichten).

## Offene Punkte für den Betreiber

1. Konto-Login im Worker/Sandbox – Annahme: nur möglich, wenn die CLI zwischengespeicherte Anmeldedaten nutzt, die der Betreiber einmalig bereitstellt; sonst API-Schlüssel.
2. Kosten- und Nutzungsangaben – Annahme: nur anzeigen, was die CLI ausgibt; bei Konto-Anmeldung keine Kosten in Währung.
3. Modellliste – Annahme: kleine feste Liste plus Freitextfeld, kein Abruf zur Laufzeit.
4. Zeitplan – Annahme: eigenes Umsetzungsticket nach der Freigabe.

## Nicht Teil dieser Entscheidung

- Änderungen am `plugin-sdk`.
- Weitere Agenten.
- Abrechnung und Kontingente beim Anbieter.
