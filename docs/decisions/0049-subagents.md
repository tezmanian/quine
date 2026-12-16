# Entscheidung 0049: Subagents für Coding-Agenten (Werkzeug `Task`)

Stand: 2026-12-15 · **freigegeben durch den Betreiber (16.12.2026, 15:52); die offenen Punkte gelten mit den Annahmen dieses Entwurfs.** Anlass: Abgetrennt aus #240 (Skills ausdrücklich aufrufen). Manche Planungs-Skills, z. B. „Elephant & Goldfish“, brauchen Subagents für parallele Prüfungen. Eine neue Fähigkeit des Agenten braucht ihre Sicherheitsprüfung vor dem Bau, nicht erst im PR. Dieser Entwurf konkretisiert 0036 Abschnitt 5 und Baustein E; er ändert 0036 nicht. **Nur Entwurf, keine Umsetzung.** Umgesetzt wird nach der Freigabe in eigenen Tickets (Bausteine A–G).

## Ausgangslage

- **0036 Abschnitt 5 / Baustein E** (freigegeben) legt fest: Subagents laufen mit denselben Grenzen (Sandbox, Werkzeuge, Netz) und erben höchstens die Rechte des Agenten; `maxSubagents` wird geprüft; Zeitgrenze und Kosten (0035) gelten für alles zusammen; Definitionen kommen nur aus dem Standard-Branch und der Sammlung, nie aus dem PR-Branch. Wie das technisch durchgesetzt wird, ließ 0036 offen.
- **0029 B:** Skills kommen nur aus dem Standard-Branch. Für Subagent-Definitionen gilt dasselbe Vertrauensmodell.
- **0035:** Kosten und Tokens je Lauf kommen aus `result` (`total_cost_usd`, `usage`, `modelUsage`).
- **Eigene Messung** (`plugins/agent-claude-code/VERIFIED.md`, CLI **2.1.330**, ohne Token, nur `system/init`): Das Werkzeug heißt in `init.tools` `Task`. Mit `--setting-sources project` erscheint eine Definition, die nur im Arbeitsbaum unter `.claude/agents/` liegt, in `init.agents`. Ohne Wirkung auf die Liste blieben `--disallowedTools "Task(name)"`/`"Agent(name)"`, `--settings` mit `permissions.deny` oder `disableAllAgents`, `--agents` und `--allowedTools "Task(general-purpose)"`. Heute ist deshalb `capabilities.subagents = false` (Claude-Plugin, Codex), `Task` ist gesperrt, der Server liefert `off`.
- **Schon vorbereitet im Code:** Profilfelder `subagents` (`off`/`on`) und `maxSubagents` (1–8, Standard 3) in `apps/server/src/agents.ts`; der Claim reicht sie weiter und setzt `off`, wenn das Plugin die Fähigkeit nicht meldet (`apps/server/src/quine.ts`); der Worker klemmt die Werte und reicht sie als lokale Erweiterung `AgentTask & { subagents?: { max: number } }` durch; das Claude-Plugin ignoriert das Feld mit Hinweis (`adapter.ts`). Siehe `inbox/2026-12-11-subagents-sdk.md` und `inbox/2026-12-11-subagents-offen.md`.
- **Dokumentation:** Die offizielle Claude-Code-Doku war beim Schreiben dieses Entwurfs aus der Sandbox **nicht erreichbar** (Proxy verweigerte die Verbindung; `inbox/2026-12-15-subagents-doku.md`). Aussagen zu `Task`, Hooks, `modelUsage` und Frontmatter sind daher unten **nicht belegt**; sie stehen als zu prüfende Annahme. Vor der Freigabe bzw. vor Baustein A sind sie gegen die Doku zu belegen, mit Link und CLI-Version. Zu lesen sind die Seiten *Subagents*, *Settings/Permissions*, *Hooks* und *Headless/SDK-Ausgabe* auf `https://code.claude.com/docs/`. Belegt ist nur, was oben als eigene Messung steht.

## Entscheidung

Leitlinie: **Fail closed.** Kann eine Grenze nicht belegt oder durchgesetzt werden, bleibt die Funktion aus.

### 1. Grenzen

| Grenze | Festlegung | Belegt? |
|---|---|---|
| Zeit (`agent.timeoutMs`, `agent.maxTimeoutMs`) | Gilt für den ganzen CLI-Prozess und damit für alle Subagents, die in ihm laufen. Der Worker beendet den Prozess bei Ablauf; Subagents haben keine eigene, längere Frist. | Annahme: Subagents laufen im selben Prozess. Mit echter CLI prüfen (Baustein B). |
| Werkzeuge (`--allowedTools`, Verbote) | Gelten auch für Subagents. Nicht auf Vertrauen: Ein `PreToolUse`-Hook prüft Aufrufe auch aus Subagents gegen dieselbe Liste. | Nicht belegt, ob Hooks in Subagents feuern. Prüfen. |
| Kosten/Tokens | Die Grenze aus 0035 gilt für den Lauf inklusive Subagents. Tokens und Kosten der Subagents stehen in `usage` (`tokens`, `costUsd`, `models`); Quelle ist `result.modelUsage`/`total_cost_usd`. | Annahme der Doku; ob Subagent-Verbrauch enthalten ist, mit echtem Lauf messen (Baustein C). |
| Anzahl gleichzeitiger Subagents | `maxSubagents`, siehe Abschnitt 4. | – |

Kann nicht gezeigt werden, dass Zeit und Kosten die Subagents einschließen, bleibt die Funktion aus (kein Betrieb mit einer nicht belegten Grenze).

### 2. Herkunft der Definitionen

Befund: Die CLI 2.1.330 lädt mit `--setting-sources project` `.claude/agents/` des Arbeitsbaums, also des PR-Branches. Ein Agent, der eine Datei dorthin schreibt, könnte sich so einen Subagent mit eigenen Rechten bauen. **Das darf nie wirken.**

Optionen, in dieser Reihenfolge der Empfehlung:

1. **Arbeitsbaum-Verzeichnis ausblenden:** Der Worker entfernt `.claude/agents/` vor dem Lauf aus dem Arbeitsbaum (nicht aus dem Commit: Datei bleibt im Git-Index/Branch, wird danach wiederhergestellt) und setzt es nach dem Lauf zurück. Auch Änderungen des Agenten dort werden verworfen. Ändert den Arbeitsbaum; der Worker muss das sicher zurücksetzen (Test: Abbruch, Timeout, Absturz).
2. **`--setting-sources` ohne `project`** plus eigene, vom Worker erzeugte Einstellungen. Nachteil: Alle sonstigen Projekteinstellungen entfallen (gemessen). Nur wenn das vertretbar ist.
3. **Neuere CLI-Version**, die eine Abschaltung kennt. Nicht belegt; bei jedem CLI-Update neu zu messen.

Eigene Definitionen kommen ausschließlich über `--agents` (oder einen vom Worker bereitgestellten Plugin-Ordner), erzeugt aus `refs/quine/default-branch` und der Sammlung. Beim Übernehmen werden die Felder `tools`, `permissionMode`, `mcpServers` und `hooks` aus dem Frontmatter gestrichen, damit eine Definition keine Rechte über die des Agenten hinaus bekommt (Annahme, dass diese Felder existieren und wirken; gegen die Doku prüfen).

**Nachweis:** Ein Test liest `system/init.agents` und verlangt, dass kein Name aus dem Arbeitsbaum vorkommt. Ohne diesen Nachweis (Test rot, CLI-Version unbekannt, Feld fehlt) bleibt `capabilities.subagents = false`.

### 3. Werkzeuge und Netz

- Subagents erben **höchstens** die Werkzeuge des Agenten (`Read`, `Glob`, `Grep`, `Edit`, `Write`, `NotebookEdit`, `Bash`, erlaubte Skills). Kein zusätzliches `WebFetch`/`WebSearch`; auch dann nicht, wenn eine Definition es verlangt (Hook lehnt ab).
- Gleicher Container, gleiche Sandbox, gleiches Netz (Egress-Proxy mit Allowlist, 0036). Subagents bekommen keinen eigenen Zugang.
- MCP-Server (0037) nur wie beim Agenten; keine eigenen `mcpServers` in Definitionen (siehe Abschnitt 2).
- Ob Subagents standardmäßig mehr Werkzeuge erben als der Agent erlaubt, ist **nicht belegt**; der Hook aus Abschnitt 1 macht die Prüfung unabhängig davon.

### 4. Parallelität und Last

- `maxSubagents`: 1–8, Standard 3 (wie in 0036). Empfehlung: Obergrenze 4, solange keine Lastmessung vorliegt (offener Punkt).
- **Durchsetzung** nicht über den Prompt allein: Ein `PreToolUse`-Hook für `Task` zählt laufende Aufrufe (Zähler mit Sperre im Konfigurationsverzeichnis des Laufs) und lehnt ab `max` gleichzeitigen ab. Der Hook meldet die Ablehnung im Live-Log. Hält die CLI die Ablehnung nicht ein (Stream zeigt mehr als `max` gleichzeitige Subagents), **bricht der Lauf ab**.
- Subagents laufen im selben Container; sie belegen **keinen** zusätzlichen Slot von `worker.concurrency`. Dafür steigt die Last (CPU, Speicher, API-Rate) je Container um bis zu `1 + max`. Folge: Der Betreiber muss `worker.concurrency × (1 + maxSubagents)` gegen die Host-Ressourcen abwägen; die Doku (Baustein G) sagt das ausdrücklich. Ob Subagents selbst Subagents starten können, ist nicht belegt; Tiefe 1 wird per Hook erzwungen.

### 5. Schnittstelle

- `packages/plugin-sdk/src/index.ts` bleibt **unverändert**. Die Freigabe kommt als lokale Erweiterung `AgentTask & { subagents?: { max: number } }` (Worker, `apps/worker/src/job.ts`), `max` ganze Zahl 1–8. Das Feld fehlt = aus. Der Vorschlag für eine spätere additive SDK-Änderung steht in `inbox/2026-12-11-subagents-sdk.md`.
- Das Plugin meldet die Fähigkeit in `quine-plugin.json` (`capabilities.subagents`). Der Server liefert `on` nur, wenn Einstellung **und** Fähigkeit passen (bereits so in `quine.ts`).
- **Andere Agent-Plugins** (Codex, Gemini, ACP): `capabilities.subagents = false`, der Server liefert `off`, das Plugin ignoriert das Feld und meldet im Live-Log einmal „Subagents: vom Plugin nicht unterstützt“. Eine Freigabe pro Plugin erfolgt erst mit eigenem Nachweis nach Abschnitt 7.

### 6. Einstellung

- Die Einstellung sind die bestehenden Profilfelder `subagents` und `maxSubagents` je Agent/Rolle (0036); ein zusätzliches globales `agent.subagents` ist nicht nötig. Standard: **aus**. Ein Projekt oder eine Rolle schaltet ein, nicht der Server-Standard.
- **Rollen:** Planer ja (parallele Prüfungen, Anlass #240), nur auf Antrag und mit `on` je Profil. Reviewer und Plan-Kritiker: nur lesend, ebenfalls nur auf Antrag; Subagents erben den Lesemodus der Rolle. Implementer: vorerst nein, weil parallele Schreibzugriffe im selben Arbeitsbaum Konflikte machen (0036 sieht „kein paralleles Bauen am selben Branch“ vor) – Betreiberfrage.
- Neue Web-Texte (Label, Beschreibung, Optionen) in `apps/web/src/messages/{de,en}/settings.json` im selben PR (`settings-i18n.test.ts`). Die Web-UI blendet den Schalter aus, wenn das Plugin die Fähigkeit nicht meldet.

### 7. Nachweis

- **Manueller Lauf mit echter CLI und Token** (Betreiber oder Entwickler mit Token): Eintrag in `plugins/agent-claude-code/VERIFIED.md` mit CLI-Version. Zu belegen: `init.agents` ohne Arbeitsbaum-Definitionen; Hook lehnt den (max+1)-ten gleichzeitigen Aufruf ab; Zeitlimit beendet auch laufende Subagents; Tokens/Kosten der Subagents erscheinen in `modelUsage`; ein Subagent kann nicht mehr Werkzeuge nutzen als der Agent (z. B. `WebFetch`); `parent_tool_use_id` im Stream.
- **CI-Tests mit aufgezeichnetem Stream** (vitest, ohne Token): Übersetzung (`id`/`parentId`), Zählung von `usage`, Hook-Zähler, Streichen der Frontmatter-Felder, Abbruch bei Überschreitung.
- **Live-Log:** Zeile „Subagents: bis zu N“ zu Beginn; Aufrufe der Subagents eingerückt unter dem Agenten; Ablehnungen sichtbar.
- **Nicht durchsetzbare Grenze** ⇒ Lauf bricht ab bzw. Funktion bleibt aus; nie stilles Weiterlaufen.

## Bausteine (jeder für sich mergebar)

| | Inhalt | Voraussetzung | Nachweis |
|---|---|---|---|
| **A** | Definitionen des Arbeitsbaums ausschließen (Abschnitt 2) | Doku belegt (Abschnitt „Ausgangslage“) | Test über `init.agents`; Worker-Test zum Zurücksetzen bei Abbruch/Timeout. Voraussetzung für alles Weitere. |
| **B** | Obergrenze per `PreToolUse`-Hook, Zähler, Tiefe 1, Abbruch bei Verstoß (Abschnitte 1, 4) | A | Hook-Zähler-Tests; manueller Lauf. |
| **C** | Tokens/Kosten der Subagents in `usage`, Kostengrenze (0035) | A | Test mit aufgezeichnetem `result`; manueller Lauf. |
| **D** | Definitionen aus Standard-Branch und Sammlung über `--agents`, Frontmatter säubern | A | Test mit Frontmatter-Fixtures. Offen: kennt die Sammlung Subagent-Definitionen? |
| **E** | Freigabe im Plugin (`capabilities.subagents = true`) und Einstellung je Projekt/Rolle inkl. Texte de/en | A, B, C | `settings-i18n.test.ts`, Claim-Tests, Rollen-Tests. Erst nach A–C. |
| **F** | Live-Log: `id`/`parentId`, Einrückung, Hinweise | B | Stream-Übersetzungstest, Web-Test der Sitzungsansicht (`agent-session.ts`). |
| **G** | Doku: `SPEC.md`, `ARCHITECTURE.md`, `VERIFIED.md`, Last-Hinweis | je Baustein | Prüfung im PR. |

Bis A–C gemergt und belegt sind, bleibt alles aus.

## Offene Punkte für den Betreiber (mit Annahme)

1. **Rollen mit Subagents:** Annahme: Planer, Reviewer und Plan-Kritiker auf Antrag, Implementer nein.
2. **Obergrenze:** Annahme: Standard 3, harte Obergrenze 4 statt 8, bis Lastmessung vorliegt.
3. **Eigene Definitionen** aus Sammlung/Standard-Branch gewünscht? Annahme: erst nach A–C (Baustein D), zunächst nur eingebaute Subagents.
4. **Verhalten bei Verstoß:** Annahme: Hook lehnt den Aufruf ab; bei Umgehung bricht der Lauf ab.
5. **Wege aus Abschnitt 2:** Annahme: Option 1 (Ausblenden und Zurücksetzen).
6. **Doku-Belege:** Wer prüft die in der Ausgangslage genannten Seiten (Zugriff aus der Sandbox fehlt)?

## Nachtrag bei der Freigabe: Belege aus der offiziellen Doku (16.12.2026)

Gelesen am 15.12.2026: [Subagents](https://code.claude.com/docs/en/sub-agents), [Hooks](https://code.claude.com/docs/en/hooks), [Headless / `claude -p`](https://code.claude.com/docs/en/headless). Die Punkte gelten für die Umsetzung als verbindliche Ergänzung; wo sie einer Aussage oben widersprechen, gilt der Nachtrag.

**Belegt (stützt den Entwurf):** Werkzeug-Aufrufe in Subagents lösen dieselben `PreToolUse`/`PostToolUse`-Hooks aus, mit `agent_id` und `agent_type` in der Eingabe. Subagents übernehmen die Berechtigungsregeln des Hauptlaufs und werden nur eingeschränkt, nicht erweitert (Ausnahme: unter `bypassPermissions`, `acceptEdits` oder auto gilt der Modus des Hauptlaufs). Frontmatter-Hooks aus Agent-Dateien des Projekts laufen erst nach Bestätigung des Workspace-Trust, ein `-p`-Lauf gilt nicht als Bestätigung. `parent_tool_use_id` ordnet Nachrichten im `stream-json` dem startenden Aufruf zu (Baustein F).

**Anpassungen:**
1. **Name:** Das Werkzeug heißt seit Claude Code 2.1.63 `Agent`; `Task(...)` gilt als Alias. Regeln und Hook-Matcher prüfen `Agent` und den Alias.
2. **Verschachtelung:** Standard sind bis zu drei Ebenen. Der Worker setzt `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`; der Hook bleibt Gegenprüfung.
3. **Parallelität:** Standard sind mindestens 20 gleichzeitig. Der Worker setzt `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` auf `maxSubagents`; der Hook-Zähler aus Abschnitt 4 wird Gegenprüfung.
4. **Hintergrund-Subagents** sind der Standard. `claude -p` wartet danach bis zu 10 Minuten (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`). Die Zeitgrenze des Workers (Abschnitt 1) schließt diese Wartezeit ein bzw. begrenzt die Variable.
5. **Herkunft der Definitionen (Abschnitt 2):** Reihenfolge bei gleichem Namen: verwaltete Einstellungen > `--agents` > `.claude/agents/` > `~/.claude/agents/` > Plugin. `--agents` überschreibt nur gleichnamige Definitionen; neue Namen aus dem Arbeitsbaum blieben sichtbar, das Ausblenden bleibt deshalb nötig. `--bare` scheidet aus, weil es auch die Hooks aus `--settings` abschaltet.
6. **Sperren je Name:** `permissions.deny` bzw. `--disallowedTools` mit `Agent(<name>)` sperrt laut Doku den Aufruf, auch wenn `init.agents` die Definition weiter listet. Ob der Aufruf wirklich abgelehnt wird, ist der Prüfpunkt von Baustein A.

**Weiter nicht belegt (vor der Freigabe der Funktion mit echter CLI messen):** ob `total_cost_usd`/`modelUsage` im Ergebnis die Subagents einschließen, und ob ein `PreToolUse`-Hook den `Agent`-Aufruf selbst sicher ablehnt. Bis das belegt ist, bleibt die Funktion aus (Leitlinie fail closed).

## Nicht Teil dieser Entscheidung

- Die Umsetzung der Bausteine.
- Das ausdrückliche Aufrufen von Skills (#240).
- Änderungen an `packages/plugin-sdk/src/index.ts` (nur Vorschlag in `inbox/`).
- Änderungen an 0036 oder anderen Entscheidungen.
