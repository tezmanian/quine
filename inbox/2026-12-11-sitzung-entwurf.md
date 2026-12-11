# Entwurf Artboard „Sitzung“ (Agent-Log lesbar)

**Status: zur Freigabe. Das Label `quine` wird erst nach Freigabe des Entwurfs gesetzt.**

Der Betreiber hat den Plan freigegeben; dieser Entwurf beschreibt die Zustände der Ansicht, wie sie in `apps/web/src/components/session-view.tsx` umgesetzt sind.

## Aufbau
Karte „Live-Log“ → Kopfzeile mit Titel und Umschalter **Roh-Ansicht / Sitzung** → Werkzeugleiste (Suchfeld, Treffer „2 von 5“ mit Vor/Zurück, Filter *Alles · Nur Befehle · Nur Änderungen*, **Zum ersten Fehler**) → Liste der Schritte. Download und Datei-/Prüfungsübersicht darüber bleiben unverändert.

## Zustände
| Zustand | Darstellung |
|---|---|
| Nachricht | `12:00:01 · Bauen · Agent · Text`, ohne Aufklappen; lange Texte zweizeilig mit ▸ |
| Werkzeugaufruf zugeklappt | Zeile mit Art (Befehl, Datei gelesen, Änderung, …), Kurztext, rechts „Dauer ca. 2 s“ |
| Werkzeugaufruf aufgeklappt | ▾, darunter Detailblock mit Linie links |
| Befehl | aufgeklappt: Befehl als Code; **Exit-Code** und **Ausgabe** nur, wenn vorhanden, sonst „nicht verfügbar“ |
| Diff | aufgeklappt: `-` rot, `+` grün, höchstens 200 Zeilen, Hinweis „Der Diff ist gekürzt“ |
| Skill / MCP | Art „Skill“ mit Skill-Name bzw. „MCP“ mit `Server · Werkzeug` |
| Subagent | Art „Subagent“; Schritte darunter 16 px je Ebene eingerückt, **nur** wenn das Ereignis eine Zuordnung trägt, sonst Hinweis „Zuordnung … nicht verfügbar“ |
| Fehler | roter Balken links, Art in Rot (Fehlschlag, Freigabe nötig, Limit, rote Prüfung, Exit-Code ≠ 0) |
| Treffer | gelber Hintergrund, aktueller Treffer mit Rahmen |
| Leer | „Keine Schritte für diese Filter.“ bzw. bisheriger Text „Keine Ereignisse“ |
| Laden | bisheriger Ladehinweis |
| Lang | nur die letzten 300 Schritte, „Frühere Schritte anzeigen (n)“ |

Dauer ist eine Näherung (bis zum nächsten Ereignis desselben Laufs; Tooltip sagt das).
