# Skills aus dem Repo (0029 B): offene Punkte

Stand: Umsetzung von Entscheidung 0029, Baustein B. Alles unten ist offen oder eine Abweichung vom Plan und braucht eine Entscheidung des Betreibers.

## 1. Referenz `refs/quine/default-branch` statt Commit-ID im SDK

Das SDK trägt nur Namen und Modus (`AgentTask.skills`); den Inhalt muss das Plugin selbst lesen. Die Sandbox hat den Klon gemountet, `origin/HEAD` ist dort sichtbar, aber der Agent kann Referenzen im Klon ändern (auch die eines früheren Laufs im selben Job).
Umgesetzt: Der Worker setzt vor jedem Agent-Lauf `refs/quine/default-branch` auf den festgehaltenen Commit des Standard-Branches; das Plugin liest nur von dort.
Das ist eine Absprache zwischen Worker und Plugin außerhalb des SDK (Konstante `SKILLS_REF` in beiden Paketen, gespiegelt).
**Frage:** Soll das ein SDK-Feld werden (z. B. `AgentTask.skills.ref`)? Das wäre eine zweite SDK-Änderung über 0029 hinaus; deshalb nicht umgesetzt.

## 2. Fähigkeit „Skills unterstützt“ am Adapter

Das SDK hat keine Fähigkeit dafür. Der Worker kennt eine feste Liste (`SKILLS_AGENT_IDS = ["claude-code"]`) und warnt beim Start einmal, wenn der Agent nicht darin steht.
**Frage:** Reicht das, oder soll ein Plugin das im Manifest (`quine-plugin.json`) melden?

## 3. Methode, um die Skills des PR-Branches auszublenden

Mit der echten CLI 2.1.330 geprüft (`plugins/agent-claude-code/test/skills.test.ts`, wird übersprungen, wenn `claude` 2.1.330 fehlt):
`--setting-sources project` lädt `.claude/skills` des Arbeitsbaums; ohne `project` ist auch das Projekt-Gedächtnis (`CLAUDE.md`/`AGENTS.md`) aus. Gewählt ist deshalb `skillOverrides` (`off`) für die Namen im Arbeitsbaum plus `--allowedTools`-Regeln `Skill(quine-skills:<name>)`.
Grenzen:
- Skills, die der Agent erst während des Laufs anlegt, oder Skills in Unterordnern (werden beim Zugriff nachgeladen) sind nicht ausgeblendet; ausführen darf er sie nicht (keine Regel in `--allowedTools`).
- Die Regelform `Skill(<plugin>:<name>)` ist aus den Texten der CLI abgeleitet, nicht mit einem Modellaufruf belegt (kein Netz in der Sandbox). Stimmt sie nicht, wären die erlaubten Skills abgelehnt (sicher, aber nutzlos). **Bitte beim ersten echten Lauf prüfen**: Ruft der Agent `quine-skills:<name>` auf, ohne dass es abgelehnt wird?
- Die Namen `doctor` und `plugin-authoring` (Skills der eingebauten Plugins von 2.1.330) stehen fest in `BUILTIN_SKILLS`; eine neue Version der CLI kann weitere mitbringen. `DEFAULT_IMAGE_VERSION` ändern heißt, den Echt-CLI-Test mitlaufen zu lassen.

## 4. Ungültige Einstellung

Der Server lehnt ungültige Werte ab. Ein Wert, den der Worker trotzdem nicht versteht (z. B. nach einem Import oder einer älteren Server-Version), gilt dort als `none` mit Hinweis, nicht als `all` (sicherer als mehr zu öffnen).

## 5. Web-UI

Der Abschnitt „Skills“ erscheint über das Register von selbst (Texte in `de.json`/`en.json`). Eine Anzeige der gefundenen Skills im Standard-Branch (wie der Repo-Teil bei den Prompts) gibt es nicht; die Namen stehen im Live-Log („Skills: …“).

## 6. Nicht umgesetzt

- Playwright-Specs: Die Web-UI hat nur Register-Texte bekommen, keine neue Seite; geprüft sind `settings-i18n.test.ts` und die Tests von Server, Worker und Plugin.
- Skills in Unterordnern von `.claude/skills/` (`<name>/…` mit weiterer Verschachtelung) werden als Dateien des Skills mitgenommen, aber nicht als eigene Skills erkannt.
