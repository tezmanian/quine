# Entscheidung 0013: Web-UI (Runde 8)

Stand: 2026-12-06 · freigegeben durch den Betreiber.

## 1. Aufbau

- `apps/web`: Next.js 16 (App Router), TypeScript strict, Tailwind, shadcn/ui. Aktuelle Doku prüfen.
- **Ports:** Die Web-UI ist der Einstieg und lauscht auf `3000` (`QUINE_WEB_PORT`). Der Server wechselt auf `3001` (`QUINE_PORT`, Standard ändern). Beide standardmäßig nur auf `127.0.0.1`.
- **Zugriff auf den Server nur über Next.js auf dem Server** (Route Handler / Server Actions): `QUINE_SERVER_URL` und, falls gesetzt, `QUINE_UI_TOKEN` bleiben auf dem Server von Next.js. Der Browser sieht kein Token.
- **Live-Ereignisse:** Der Browser holt sich über Next.js ein Ticket und verbindet sich damit direkt per WebSocket mit dem Server (Entscheidung 0006, Punkt 3). Der Parameter `?access_token=` entfällt.

## 2. Server-Ergänzungen (in dieser Runde)

- `POST /api/events-ticket` → `{ ticket, expiresAt }`: zufällig, 60 Sekunden gültig, einmal nutzbar, nur im Speicher. `/events?ticket=…` nimmt es an. `?access_token=` wird entfernt.
- Erlaubter Ursprung für den WebSocket: `QUINE_WEB_ORIGIN` (Standard `http://localhost:3000` und `http://127.0.0.1:3000`); andere `Origin`-Header → abgelehnt.
- **Verlauf der Lauf-Ereignisse:** Der Server schreibt alle `run.event` je Lauf als JSON-Zeilen nach `<QUINE_DATA_DIR>/runs/<runId>.jsonl` (höchstens 5 MB je Lauf, danach eine Abschlusszeile „gekürzt“). `GET /api/runs/:id/events` liefert den Verlauf. Kein SDK-Eintrag nötig; Ereignisse sind Protokoll, keine Domänendaten.
- **Änderungen anfordern:** `POST /api/tasks/:id/request-changes` mit `{ comment }` → `changes-requested` über `next()`. Der Kommentar geht an den Planer der nächsten Runde und als Kommentar an den PR.

## 3. Seiten

- **Projekte:** Liste, anlegen (Repo-URL mit der Prüfung des Servers, Stufe, parallele Läufe), bearbeiten.
- **Chat:** Aufgabe an ein Projekt geben.
- **Board:** Spalten nach `TaskStatus`, blockierte Aufgaben sichtbar markiert (`blockedBy`, Entscheidung 0005, Punkt 7).
- **Aufgabe:** Plan mit Freigeben/Ablehnen (Kommentar), Start-Knopf in Stufe „Vorschlag“, Abbrechen, Erneut versuchen, Änderungen anfordern; Live-Log (Verlauf + WebSocket); geänderte Dateien je Lauf **ohne Doppelte** (Entscheidung 0010, Punkt 6); Link zum PR. Eine eigene Diff-Ansicht entfällt in Phase 1: der PR auf GitHub zeigt den Diff.
- **Plugins:** Liste mit Ladefehlern; Konfigurationsformular aus `configSchema`; Secrets nur als „gesetzt/nicht gesetzt“, nie im Klartext.
- **Fehler** des Servers (`server.error`) als Hinweis in der Oberfläche.

## 4. Sprache und Stil

Oberfläche auf Deutsch. Schlicht und gut lesbar; Status mit Text, nicht nur Farbe.

## 5. Tests

Unit-Tests für die Logik (vitest), ein Playwright-Smoke-Test gegen echten Server + Fake-Agent (Projekt anlegen, Aufgabe senden, Plan freigeben, Live-Log sehen, Aufgabe wird `in-review`). Playwright läuft in der CI nur, wenn die Browser installiert sind; sonst als eigener Job (Begründung im PR-Text).
