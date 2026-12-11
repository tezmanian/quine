# Entscheidung 0035: Kosten je Lauf und je Ticket

Stand: 2026-12-11 · Vorschlag, wartet auf Freigabe durch den Betreiber. Anlass: Gespräch am 11.12. Der Betreiber möchte zu jeder Stufe (Planung, Bau, Review …) den „API-Preis“ sehen und am Ende eine Zusammenfassung, was ein Ticket gekostet hat.

## Ausgangslage

- Claude Code liefert am Ende jedes Laufs (`type: "result"`) die Felder `total_cost_usd` (Preis, den der Lauf über die API gekostet hätte; auch im Abo berechnet), `usage` (Input, Output, Cache-Lesen, Cache-Schreiben) und `modelUsage` (je Modell Tokens und Kosten).
- Das Plugin `agent-claude-code` (`translate.ts`) meldet davon nur `input_tokens + output_tokens` als `usage.tokens`. Cache-Tokens, Kosten und Modell gehen verloren. Die Token-Zahl ist damit deutlich zu niedrig, weil bei langen Läufen der größte Teil Cache-Lesen ist.
- Das SDK-Ereignis `usage` kennt nur `tokens`, `limitHit` und `resetsAt`. Der Server schreibt die Token-Zahl nur als Logzeile; gespeichert wird sie nicht.

## Entscheidung

### 1. SDK (einzige Änderung an `packages/plugin-sdk/src/index.ts`)

Das Ereignis `usage` bekommt optionale Felder. Ältere Plugins bleiben gültig.

```ts
| {
    type: "usage";
    tokens?: number;            // bisher; künftig Summe aller Tokens inkl. Cache
    limitHit?: boolean;
    resetsAt?: IsoDate;
    costUsd?: number;           // API-Preis des Laufs laut Agent (Schätzung, keine Rechnung)
    models?: Array<{
      model: string;            // z. B. "claude-sonnet-5-5"
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      costUsd?: number;
    }>;
  }
```

Mehrere `usage`-Ereignisse in einem Lauf gelten als Stände. Es zählt das letzte mit `costUsd` bzw. `models`, es wird nichts addiert. So kann ein Plugin auch Zwischenstände melden.

### 2. Plugin `agent-claude-code`

- `tokens` = Input + Output + Cache-Lesen + Cache-Schreiben. Das behebt den Zählfehler. Es darf vorab als eigener Fix kommen, weil dafür keine SDK-Änderung nötig ist.
- `costUsd` aus `total_cost_usd`, `models` aus `modelUsage`. Fehlt ein Feld, wird es weggelassen, nicht als 0 gemeldet.
- Werte werden auf vernünftige Grenzen geprüft (keine negativen Zahlen, höchstens 20 Modelle, Modellname höchstens 100 Zeichen).

Andere Agent-Plugins (Codex, Gemini, ACP) melden, was sie können. Ohne Preis bleibt `costUsd` leer. Eine eigene Preistabelle im Server gibt es bewusst nicht: Die Preise ändern sich, und der Agent weiß es genauer.

### 3. Server

- Je Lauf speichert der Server die letzte Meldung (Tokens je Art, Kosten, Modelle) in `<dataDir>/run-usage.json` (atomar, nur der Server schreibt). Das SDK hat am `Run` kein Feld dafür; dieses Muster nutzt auch `review-agent.json`. Export und Import nehmen die Datei mit.
- Die Stufe eines Laufs ergibt sich aus der Rolle bzw. Art des Jobs: Planung, Prüfer, Rückfrage-Agent, Bau, CI-Reparatur, Konfliktlösung, Review, Lernlauf.
- API: Die Aufgaben-Ansicht bekommt je Lauf `usage` und je Aufgabe die Summe (`costUsd`, Tokens, je Stufe, je Modell). `GET /api/projects/:id/usage?from&to` liefert eine Übersicht nach Tag, Stufe und Modell; das MCP-Werkzeug `get_task` liefert die Summe mit.
- Lauf ohne Kostenangabe: Er zählt bei den Tokens mit. Die Summe ist dann als „unvollständig“ markiert.

### 4. Anzeige

- **Timeline der Aufgabe:** je Stufe Modell, Tokens und „API-Preis ≈ 0,42 $“. Die Bezeichnung lautet immer „API-Preis (Schätzung)“, mit dem Hinweis, dass im Abo nichts abgerechnet wird.
- **Kopf der Aufgabe:** Summe bis jetzt.
- **Projektseite:** Übersicht nach Tag, Stufe und Modell sowie die teuersten Aufgaben.
- **Zusammenfassung am Schluss:** Wenn eine Aufgabe endet (gemergt, abgelehnt oder abgebrochen), schreibt der Server einen Kommentar ins Ticket, mit Marker und einmal je Aufgabe:
  - eine Tabelle Stufe → Läufe, Modell, Tokens, API-Preis;
  - die Summe, die Dauer vom Annehmen bis zum Ende und die Zahl der Nachbesserungen.

  Diesen Kommentar schaltet die Einstellung `usage.ticketSummary` (`on` Standard, `off`). Bei `off` steht die Zusammenfassung nur in der Web-UI.
- Beträge in USD mit zwei Nachkommastellen, unter 0,01 als „< 0,01 $“. Das Zahlenformat richtet sich nach der Sprache der Web-UI; das Ticket ist auf Deutsch.

## Bausteine

- **A (Plugin + SDK + Server-Speicher):** SDK-Felder, Plugin liest alles aus, `run-usage.json`, Felder in den Ansichten und der API, Export/Import. Der reine Token-Fix im Plugin darf vorab als eigener kleiner PR kommen.
- **B (Anzeige + Zusammenfassung):** Timeline, Kopf der Aufgabe, Projektübersicht, Kommentar am Schluss, Einstellung `usage.ticketSummary` (Texte in `messages/<sprache>/settings.json`). Setzt A voraus.

## Nicht Teil dieser Entscheidung

- Budgets oder Grenzen („Abbruch ab 5 $“). Das kann später auf den gespeicherten Werten aufbauen.
- Echte Abrechnung im Abo (Limits, Wochenkontingent): Die bleibt bei `limitHit`/`resetsAt`.
