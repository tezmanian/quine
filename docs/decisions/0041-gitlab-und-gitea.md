# Entscheidung 0041: GitLab und Gitea als Code-Hoster und Ticketsystem

Stand: 2026-12-12 · **freigegeben durch den Betreiber (13.12.2026, 18:50)**. Anlass: Gespräch am 12.12. und Ticket #72. Quine soll neben GitHub auch mit GitLab und Gitea arbeiten, jeweils als Code-Hoster (Repo, Merge-/Pull-Request, CI) und als Ticketsystem, auch selbst betrieben.

## Ausgangslage

- Das SDK trennt Code-Hoster (`ScmProvider`) und Ticketsystem (`TrackerProvider`). Es gibt je ein Plugin für GitHub (`scm-github`, `tracker-github-issues`).
- Viele Funktionen sind optionale Methoden im SDK (`getChecks`, `getCheckLog`, `rerunFailedChecks`, `listReviewFeedback`, `mergePullRequest`, `listPullRequestFiles`, `listLabelEvents`, `listBlockers` …) oder Zusatzmethoden nur im GitHub-Plugin (`compareToBase`, `commitsBehindBase`, `getBranchHead`). Fehlt eine Methode, schaltet Quine die Funktion ab und fällt auf einfaches Verhalten zurück.
- Für Tickets anlegen, Sub-Issues, Blocker setzen, Typ und nativen Status entsteht ein gemeinsames Erweiterungs-Interface (#385).
- GitLab und Gitea startet die CI schon beim Push auf einen Branch, nicht erst beim Merge-/Pull-Request.

## Entscheidung

### 1. Vier neue Plugins

| Plugin | Erweiterungspunkt | Gilt auch für |
|---|---|---|
| `scm-gitea` | `ScmProvider` | Forgejo (gleiche API, ohne Gewähr) |
| `tracker-gitea-issues` | `TrackerProvider` | Forgejo |
| `scm-gitlab` | `ScmProvider` | GitLab.com und selbst betrieben |
| `tracker-gitlab-issues` | `TrackerProvider` | GitLab.com und selbst betrieben |

Code-Hoster und Ticketsystem bleiben frei kombinierbar (z. B. Code auf Gitea, Tickets auf GitHub). `packages/plugin-sdk/src/index.ts` bleibt unverändert.

### 2. Verbindung

- Je Plugin eine **Basis-Adresse** (`baseUrl`, z. B. `https://git.example.org`) und ein **Token** als Geheimnis (Umgebung bzw. Tresor aus 0037, nie in `plugins.json`). Mehrere Instanzen desselben Systems kommen später; in dieser Entscheidung genau eine je Plugin.
- Optional eigenes CA-Zertifikat für selbst betriebene Instanzen (`caFile`), nie „TLS-Prüfung aus“.
- Die Netz-Allowlist der Sandbox bekommt die Host-Adresse aus `baseUrl` (nur Klonen und Push), die Server-Plugins sprechen die API.
- Mindestrechte des Tokens werden in `docs/betrieb.md` je System genannt (GitLab: `api` bzw. Projekt-Token mit Developer; Gitea: Repo- und Issue-Rechte).

### 3. Zuordnung der SDK-Methoden

| Quine | GitLab | Gitea |
|---|---|---|
| Pull Request | Merge Request | Pull Request |
| `getChecks`, `getCommitChecks` | Pipelines und Jobs des Commits | Actions-Läufe und Commit-Status |
| `getCheckLog` | Job-Log (`trace`) | Log des Actions-Jobs |
| `rerunFailedChecks` | fehlgeschlagene Jobs wiederholen | Lauf bzw. Job erneut starten |
| `mergePullRequest` (squash, erwarteter Kopf) | Merge mit `squash` und `sha` | Merge mit Squash; Kopf vorher prüfen |
| `listReviewFeedback` | Diskussionen/Notizen am MR | Reviews und Review-Kommentare |
| `listLabelEvents` | Label-Ereignisse | Timeline des Issues |
| `listBlockers` | Issue-Links „is blocked by“ | Issue-Abhängigkeiten |
| `compareToBase`, `getBranchHead` | Compare- und Branch-API | Compare- und Branch-API |

Was ein System nicht kann, fehlt im Plugin; dann gilt das Rückfallverhalten wie heute bei fehlenden Methoden. Die Zusatzmethoden aus #385 setzen beide Plugins mit um, soweit das System sie kennt (`capabilities()`).

### 4. Abhängigkeiten ohne „blocks“

„Blocks / is blocked by“ gibt es bei GitLab erst ab Premium; in Free nur „relates to“. Für diesen Fall (und jedes Ticketsystem ohne Abhängigkeiten) liest das Plugin zusätzlich eine Zeile im Ticket-Text: `Blocked by: #12, #15` (am Zeilenanfang, nur Nummern desselben Projekts). Quine schreibt diese Zeile selbst, wenn es Blocker setzen soll (0040) und das System keine Links kann.

### 5. CI beim Push

Weil Pipelines schon beim Push starten, gilt für GitLab und Gitea: CI-Geheimnisse nur als geschützte Variablen (GitLab „Protected“, Gitea nur für geschützte Branches), Quine-Branches sind nicht geschützt. Das steht als Pflichthinweis in `docs/betrieb.md` und als Warnung in der Plugin-Ansicht (#386), solange das Plugin es nicht prüfen kann.

### 6. Tests

- Unit-Tests je Plugin gegen nachgebaute API-Antworten (msw), alle Methoden inkl. Fehlerfälle (401/403/404/409/422, Paginierung).
- **Gitea zusätzlich als Integrationstest** gegen einen echten Gitea-Container in der CI (klein, ohne Lizenz); GitLab nur manuell gegen eine echte Instanz, dokumentiert in `VERIFIED.md`.
- Änderungen an `.github/workflows` für den Gitea-Container macht der Betreiber.

## Bausteine

- **A** `scm-gitea` und `tracker-gitea-issues` (zuerst, weil leicht zu testen), Doku, Integrationstest.
- **B** `scm-gitlab`.
- **C** `tracker-gitlab-issues` inkl. Rückfall „Blocked by:“-Zeile.
- **D** Zusatzmethoden aus #385 für Gitea und GitLab (nach #385).
- **E** Web: Einrichtung in der Plugin-Verwaltung (#386) mit Verbindungstest (Token gültig, Rechte, Version der Instanz).

## Offene Punkte für den Betreiber

1. ~~Reihenfolge~~ – entschieden (12.12., 17:56): **zuerst Gitea** (Baustein A), danach GitLab.
2. Welche Instanzen sollen laufen: GitLab.com oder selbst betrieben, welche Version, welche Stufe (Free/Premium)? Gitea oder Forgejo, welche Version? – *Annahme für die Umsetzung (#427, #428): aktuelle stabile Gitea-Version mit Forgejo-Kompatibilität, GitLab Free; bis der Betreiber anders entscheidet.*
3. Webhooks: zunächst nur Abfrage im Takt wie bei GitHub (Vorschlag), Webhooks später? – *Annahme für die Umsetzung: nur Abfrage im Takt.*

## Nicht Teil dieser Entscheidung

- Jira (#73), Bitbucket, Azure DevOps.
- Mehrere Instanzen desselben Systems gleichzeitig.
- Migration bestehender Projekte von GitHub auf GitLab oder Gitea.
