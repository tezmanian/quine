# Entscheidung 0048: Zugangsdaten der Coding-Agenten in der Web-UI setzen

Stand: 2026-12-14 · **freigegeben durch den Betreiber (16.12.2026, 15:52); die offenen Punkte gelten mit den Annahmen dieses Entwurfs.** Anlass: Idee des Betreibers vom 14.12.2026. Die Anmeldedaten der Coding-Agenten sollen sich auch in der Web-UI setzen lassen. Gebaut wird erst nach der Freigabe in eigenen Tickets (Label `quine` erst dann).

Mit „**Vorschlag**“ gekennzeichnete Alternativen sind meine Empfehlung; der Betreiber muss nur ankreuzen.

## Ausgangslage

- Heute stehen die Zugangsdaten nur in `deploy/.env` des Workers: `CLAUDE_CODE_OAUTH_TOKEN` (agent-claude-code) und `CODEX_AUTH_JSON` (agent-codex, über `permissions.secrets`).
- Der Tresor aus 0037 (`<dataDir>/secrets.json`, AES-256-GCM, `QUINE_SECRETS_KEY`) gilt heute nur je Projekt; global gibt es nur Vorlagen.
- Nur der Server kennt den Tresor und schreibt in die Datenbank bzw. in seine Dateien. Worker und Plugins im Worker benutzen die API.
- Der Worker führt „bekannte Secrets“ für Push-Prüfung und Log-Maskierung, einschließlich der Einzelwerte aus JSON-Secrets (#408, #469).
- `packages/plugin-sdk/src/index.ts` bleibt unverändert.

## Entscheidung

### 1. Ablage

Alternativen:

- [x] (a) **Vorschlag:** Ein neuer **globaler** Bereich `agents` im Tresor (`secrets.json`, gleiche Verschlüsselung und gleicher Schlüssel). Je Projekt optional eine Überschreibung im Projekt-Bereich, z. B. für ein zweites Abo.
- [ ] (b) Nur global, keine Überschreibung je Projekt.
- [ ] (c) Nur je Projekt.

Die Namen entsprechen den Namen aus `permissions.secrets` des Agent-Plugins (z. B. `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON`). Es gibt keine zweite Namensliste. Aufgelöst wird in der Reihenfolge Projekt, global `agents`, `.env` (siehe 4).

### 2. Weg zum Worker

- Der Server liefert den Wert **nur für den Agenten des Jobs**, zusammen mit dem Claim bzw. Job, und nur für die Namen, die das Plugin dieses Jobs in `permissions.secrets` deklariert. Andere Werte des Tresors gehen nie mit.
- Der Worker schreibt den Wert **nie auf seine Platte**, loggt ihn nie und gibt ihn nur an den Agent-Prozess weiter (Umgebung des Prozesses). Die Sandbox und alle anderen Prozesse im Lauf bekommen ihn nicht. Er steht nicht in `run-agent.json`, Prompt, Export oder Fehlermeldung.
- Nach dem Lauf verwirft der Worker den Wert aus dem Speicher.
- Hat die CLI selbst einen Ort für Anmeldedaten (Codex: `auth.json`), liegt dieser nur in einem flüchtigen Speicher (tmpfs) der Sandbox und wird nach dem Lauf entfernt. Ist das nicht möglich, übergibt der Worker den Wert nicht (Fehler statt Datei auf der Platte).

Transport, Alternativen:

- [ ] (a) Nur https zwischen Worker und Server, sonst wird der Wert nicht ausgegeben.
- [ ] (b) Nur Worker im selben Docker-Netz bzw. am Loopback-Adapter; Worker auf anderen Rechnern bekommen keine Tresor-Werte.
- [x] (c) **Vorschlag:** Wert wird ausgegeben, wenn die Verbindung https ist **oder** die Adresse des Servers im selben Docker-Netz / auf Loopback liegt (Server-Einstellung `agentSecrets.allowPlainHttpHosts`, Standard: nur Loopback und der Compose-Dienstname). Alles andere ohne https: Wert wird nicht ausgegeben, der Worker fällt auf `.env` zurück und der Job meldet das im Ticket.

Begründung: https schützt entfernte Worker; im Compose-Netz verlässt der Verkehr den Host nicht. Ein stiller Versand im Klartext über fremde Netze entfällt damit.

### 3. Codex erneuert seine Anmeldung

Die Codex-CLI schreibt bei der Erneuerung ein neues `auth.json` mit neuem `refresh_token`. Der alte `refresh_token` ist danach ungültig; ohne Rückgabe wäre der Tresor-Wert beim nächsten Job tot.

- Kommt `CODEX_AUTH_JSON` aus dem Tresor, liest der Worker nach dem Lauf das `auth.json` aus dem flüchtigen Speicher und gibt es an den Server zurück (eigener Endpunkt, Job-Token, einmal je Lauf).
- **Nur bei Änderung** (Vergleich mit dem Ausgangswert dieses Jobs). Sonst keine Rückgabe.
- **Prüfung auf dem Server:** gültiges JSON, erwartete Form, und die Secret-Prüfung (der Wert ist selbst ein Secret und darf nicht in Logs oder Antworten auftauchen). Ungültiges wird verworfen, der alte Wert bleibt.
- **Wettlauf bei parallelen Jobs:** Jeder Tresor-Wert hat einen Versionszähler. Der Claim nennt die Version, die Rückgabe sendet sie mit. Der Server übernimmt nur, wenn die Version noch die aktuelle ist (Vergleich und Schreiben unter einer Sperre). Sonst gilt: Ein späterer Job hat bereits einen neueren Stand geschrieben; die Rückgabe wird verworfen und nur im Audit vermerkt. Der neueste Stand gewinnt also nie blind.
- Parallele Jobs mit demselben Codex-Zugang teilen sich einen `refresh_token`; das kann beim Erneuern kollidieren. Vorschlag: Der Server vergibt den Wert je Zugang höchstens an einen Job gleichzeitig; weitere Jobs mit diesem Agenten warten bzw. nehmen den `.env`-Wert, falls vorhanden (offener Punkt 3).
- **Audit:** `agent_secret.refresh` mit Name, Bereich, Job und Zeit, **ohne Wert**.
- Claude (`claude setup-token`, langlebig) braucht das nicht; für `CLAUDE_CODE_OAUTH_TOKEN` gibt es keine Rückgabe.

Ob ein Name eine Rückgabe braucht, steht nicht im SDK; der Server kennt es für `CODEX_AUTH_JSON` fest (Liste `ROTATING_SECRETS` im Server). Für andere Agenten siehe 8.

### 4. Vorrang und Rückwärtsverträglichkeit

- Ein Tresor-Wert geht vor `.env`. Wird er leer gesetzt (gelöscht), gilt wieder `.env`.
- Standard: **kein** Tresor-Wert, also aus. Bestehende Installationen laufen unverändert weiter.
- Die Rangfolge ist: Projekt-Tresor, globaler Tresor `agents`, `.env` des Workers.
- Die UI zeigt je Name die Quelle der gültigen Angabe („Projekt“, „Global“, „.env“ bzw. „nicht gesetzt“), nie den Wert. Ob `.env` einen Wert hat, meldet der Worker nur als gesetzt/nicht gesetzt.

### 5. Schwärzung

- Alle Werte, die der Server dem Worker gibt, kommen in die bekannten Secrets des Worker-Prozesses für diesen Lauf (Push-Prüfung, Log-Maskierung).
- Das gilt auch für JSON-Einzelwerte (z. B. `access_token`, `refresh_token`, `id_token` in `auth.json`), wie in #408 und #469 für `.env` und Server-Spiegel eingeführt. Der Server liefert dafür die Einzelwerte nicht getrennt; der Worker leitet sie mit derselben Funktion ab.
- Wird nach der Erneuerung ein neuer Wert geschrieben, gelten Alt- und Neuwert bis Laufende als bekannt.

### 6. Rechte, Audit, UI

- **Rechte:** Setzen und Löschen nur als Admin, auf jedem Weg (REST, MCP-Schreibwerkzeuge, Chat); Token mit eingeschränkter Rolle dürfen es nicht.
- **Anzeige:** Der Wert wird nie angezeigt, auch nicht teilweise. Angezeigt werden Name, Quelle, wer zuletzt geändert hat und wann.
- **Audit:** `agent_secret.set` und `agent_secret.delete` mit Name, Bereich (global oder Projekt), wer und wann; ohne Wert, auch nicht als Länge oder Prüfsumme.
- **Anmeldung testen:** Ein Knopf je Name startet eine kurze Prüfung (ohne Agent-Lauf, ohne Quota-Verbrauch, soweit der Agent das erlaubt) und zeigt nur **Erfolg oder Fehler**, keine Details und keine Antwort des Anbieters.
- **Ort:** Alternativen:
  - [x] (a) **Vorschlag:** Seite „Agenten“ (je Agent ein Abschnitt „Zugangsdaten“, Überschreibung je Projekt in den Projekt-Einstellungen).
  - [ ] (b) Seite „Worker“.
  - [ ] (c) Einstellungen unter „Geheimnisse“.

### 7. Ohne `QUINE_SECRETS_KEY`

Die UI zeigt den Hinweis (wie bei 0037) und bietet nichts an: keine Eingabefelder, kein Knopf. Der Server lehnt Schreibaufrufe ab. Es gilt `.env` wie bisher.

### 8. Erweiterbarkeit

- Weitere Agenten (z. B. Gemini, 0046) melden ihre Zugangsdaten über `permissions.secrets`. Die UI listet sie daraus, **ohne Sonderfall je Agent**.
- Die Rückgabe nach dem Lauf (3) ist die einzige agentenspezifische Stelle und hängt am Namen, nicht am Plugin. Ein Agent, der ebenfalls erneuert, wird in die Liste im Server aufgenommen.
- `packages/plugin-sdk/src/index.ts` bleibt unverändert. Reicht das SDK nicht (z. B. ein Merkmal „erneuert sich“ je Secret), wird nur ein Vorschlag in `inbox/` abgelegt.

## Bausteine

- **A** Server und Protokoll: Tresor-Bereich `agents`, Überschreibung je Projekt, Ausgabe beim Claim, Rückgabe-Endpunkt mit Versionszähler und Prüfung, Vorrang, Audit, Rechte auf allen Wegen, Einstellung (Standard aus), Tests.
- **B** Worker: Übernahme in die bekannten Secrets inkl. JSON-Einzelwerte, Weitergabe nur an den Agent-Prozess, flüchtiger Speicher, Rückgabe bei Codex, nichts auf die Platte, Tests.
- **C** Web-UI: Setzen, Löschen, „Anmeldung testen“, Quelle und Hinweis ohne Schlüssel, Texte de/en (Bereichsdatei unter `apps/web/src/messages/`), Einstellungstexte, Tests.
- **D** Doku: `docs/betrieb.md` (Umstieg von `.env`, Transport), `SPEC.md`, `ARCHITECTURE.md`.

## Offene Punkte für den Betreiber

1. Ablage: siehe 1. Vorschlag (a) global plus Überschreibung je Projekt.
2. Transport: siehe 2. Vorschlag (c) https oder Compose-Netz/Loopback.
3. Parallele Codex-Jobs mit demselben Zugang: Vorschlag: höchstens ein Job gleichzeitig je Zugang aus dem Tresor, weitere warten.
4. Ort in der UI: siehe 6. Vorschlag Seite „Agenten“.
5. Soll „Anmeldung testen“ auch ohne Agentenlauf möglich sein (nur formale Prüfung), falls der Anbieter keinen kostenlosen Test erlaubt? Vorschlag: ja, dann mit Hinweis „nur Format geprüft“.
6. Wert bei einem Fehler der Rückgabe (Server nicht erreichbar): Vorschlag: Worker wiederholt einige Male im Speicher; schlägt es fehl, meldet der Job einen Fehler im Ticket, und der Betreiber setzt `codex login` neu.
7. Beim Löschen eines Werts sofort `.env` verwenden? Vorschlag: ja.

## Nicht Teil dieser Entscheidung

- Erzeugen der Tokens selbst (`claude setup-token`, `codex login`).
- Kontingente und Kosten der Abos (siehe 0035).
- Änderung von `packages/plugin-sdk/src/index.ts`.
- Benutzer-Anmeldungen (0017) und Projekt-Geheimnisse für MCP-Server (0037), soweit nicht oben geändert.

Verwandt: 0037 (Tresor), 0035 (Kosten), #408 (agent-codex), #469 (JSON-Secrets im Server), 0046 (Gemini).
