# Entscheidung 0040: Große Aufgaben in Teil-Tickets zerlegen

Stand: 2026-12-12 · **freigegeben durch den Betreiber (13.12.2026, 18:50)**. Anlass: Gespräch am 12.12. und Ticket #305. Sieht der Planer, dass ein Ticket zu groß für einen PR ist, soll Quine es in Teil-Tickets zerlegen und diese selbst im Ticketsystem anlegen. Das Verhalten ist je Projekt ein- und ausschaltbar und standardmäßig aus.

## Ausgangslage

- Ein Ticket ergibt heute genau einen Plan und genau einen PR (AGENTS.md: „ein Baustein pro Pull Request“).
- Große Tickets führen zu großen PRs: mehr Konflikte, mehr Review-Befunde, mehr Reparaturläufe. Der Betreiber (oder Claude in der Schicht) zerlegt sie bisher von Hand.
- `TrackerProvider` im SDK kann kommentieren, Status setzen, verlinken, Kommentare, Label-Ereignisse und Blocker lesen, aber **keine Tickets anlegen**.
- GitHub bietet Sub-Issues (`POST /repos/{owner}/{repo}/issues/{n}/sub_issues`) und Abhängigkeiten („blocked by“, schon von Quine gelesen).

## Entscheidung

### 1. Einstellung

`planning.split` (Projekt, Standard **`off`**):

| Wert | Verhalten |
|---|---|
| `off` | wie heute: immer ein Plan |
| `suggest` | der Planer darf statt eines Plans eine **Zerlegung** vorschlagen; sie wird wie ein Plan freigegeben oder abgelehnt |

Ein Modus ohne Freigabe (Zerlegung sofort anlegen) gibt es bewusst nicht. Dazu `planning.split.maxChildren` (Standard 6, höchstens 10).

### 2. Wann zerlegt wird

Der Planer entscheidet selbst, ob das Ticket für einen PR zu groß ist, und begründet es. Anhaltspunkte im Prompt (englisch): mehrere unabhängige Bausteine, mehrere Pakete mit je eigener Logik, geschätzt deutlich mehr als ein üblicher PR an Dateien oder Schritten, oder das Label `quine:epic` am Ticket. Ohne `planning.split = suggest` wird nie zerlegt, auch nicht mit `quine:epic`.

### 3. Form der Zerlegung

`plan.json` bekommt die Art `split` (statt eines normalen Plans):

- Begründung, warum zerlegt wird
- gemeinsamer Kontext (kurz), der in jedes Teil-Ticket kommt
- je Teil-Ticket: Titel (`<paket>: <was>`), Ziel, Umfang, Abnahme/Tests, Hinweis auf Dateien, Abhängigkeiten zu anderen Teilen (Index), optional Typ (siehe #381)

Die Prüfer (0029 C) bewerten auch Zerlegungen: Schnitt sinnvoll, Teile einzeln baubar, Abhängigkeiten ohne Kreis, nichts vom Ticket verloren.

### 4. Nach der Freigabe

- Quine legt die Teil-Tickets im Tracker an: Meilenstein und Priorität des Eltern-Tickets, Label `quine` (sie laufen also normal durch Planung und Freigabe), als **Sub-Issues** des Eltern-Tickets, Abhängigkeiten als „blocked by“.
- Jedes Teil-Ticket trägt einen Marker (Eltern-Ticket + Index), damit ein zweiter Versuch keine Duplikate anlegt.
- Teil-Tickets werden **nicht** weiter zerlegt (Tiefe 1). Will der Planer eines Teil-Tickets zerlegen, gilt es als Frage an den Menschen.
- Das Eltern-Ticket bekommt in Quine den Zustand „zerlegt“ (kein eigener Bau, kein PR) und einen Kommentar mit der Liste. Sind alle Teil-Tickets gemergt oder geschlossen, schließt Quine das Eltern-Ticket als erledigt; ist eins als „not planned“ geschlossen, bleibt das Eltern-Ticket offen und der Mensch entscheidet.
- Wird die Zerlegung abgelehnt, plant Quine neu (Plan oder neue Zerlegung) wie bei einem abgelehnten Plan.

### 5. Schnittstelle zum Tracker

`packages/plugin-sdk/src/index.ts` bleibt in Baustein A unverändert. Das GitHub-Plugin bekommt optionale Zusatzmethoden außerhalb des SDK (Muster `compareToBase`): `createIssue`, `addSubIssue`, `addBlocker`. Tracker ohne diese Methoden: `planning.split` lässt sich für das Projekt nicht einschalten (Hinweis in der UI). Ein Vorschlag, die Methoden ins SDK aufzunehmen (für GitLab, Gitea, Jira – #72, #73), kommt nach Baustein A in `inbox/`.

### 6. Rechte, Nachvollziehbarkeit, Kosten

- Freigeben einer Zerlegung braucht dasselbe Recht wie eine Planfreigabe (0038, `approvers`).
- Angelegte Tickets erscheinen im Audit-Log (#369) mit Akteur `system` und der freigebenden Person.
- Kosten (0035): Die Planung des Eltern-Tickets zählt beim Eltern-Ticket; die Zusammenfassung des Eltern-Tickets summiert die Teil-Tickets.

## Bausteine

- **A** (server, worker, tracker-github): Einstellung, Planer-Prompt und `split` in `plan.json`, Prüfer, Anlegen der Teil-Tickets mit Sub-Issue und Blockern, Zustand „zerlegt“, Idempotenz, Tests.
- **B** (web): Anzeige der Zerlegung zur Freigabe (Teile, Abhängigkeiten als Liste), Eltern-Ticket mit Fortschritt der Teile auf Aufgabenseite und Board.
- **C** (server): Eltern-Ticket automatisch schließen, Kosten-Summe, SDK-Vorschlag in `inbox/`.

## Nicht Teil dieser Entscheidung

- Parallele Agenten an einem gemeinsamen Branch („Missions“); jedes Teil-Ticket bleibt ein eigener PR.
- Zerlegung über mehrere Repos (0039) – geht nur, wenn jedes Teil-Ticket für sich in einem Projekt läuft.
- Automatisches Zusammenfassen kleiner Tickets.
