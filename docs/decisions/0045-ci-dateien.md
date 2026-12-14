# Entscheidung 0045: CI-Dateien nur mit Freigabe ändern

Stand: 2026-12-14 · **freigegeben durch den Betreiber (14.12.2026, 10:57).** Anlass: Ticket „Quine ändert keine CI-Workflow-Dateien ohne ausdrückliche Freigabe“. Standardmäßig hält Quine Änderungen an CI-Dateien zurück (`ci.allowChanges = off`). Umgesetzt wird erst nach der Freigabe; bis dahin ohne Label `quine`.

## Ausgangslage

- Mit dem Token-Recht „Workflows“ kann Quine `.github/workflows/*` ändern. Ein Workflow aus einem PR-Branch im selben Repo läuft mit den Secrets des Repos, bevor ein Mensch den PR gesehen hat. Bei GitLab gilt dasselbe für `.gitlab-ci.yml` mit ungeschützten Variablen.
- Der Worker prüft Commits heute auf Secrets und schützt `.quine/`-Dateien; CI-Dateien behandelt er wie jeden anderen Code. Das ist vor der Umsetzung noch mit dem Code abzugleichen.
- Rechte (0038) regeln, wer Einstellungen ändern darf, nicht, was der Agent in den Commit bekommt. Das Token-Recht selbst ist Sache des Betreibers.

## Entscheidung

### 1. Einstellung

`ci.allowChanges` je Projekt, Standard **off**. Werte:

- `off`: Änderungen des Agenten an CI-Dateien werden nicht committet, sondern als Vorschlag gemeldet.
- `on`: CI-Dateien werden wie anderer Code committet (Verhalten wie heute).

Erfasste Pfade: `.github/workflows/**`, `.gitlab-ci.yml`, `.gitlab/ci/**`.

Offene Frage: Composite Actions (`.github/actions/**`), von Workflows aufgerufene Skripte und `.github/dependabot.yml`. Vorschlag: zunächst nur die drei genannten Pfade, damit der Schutz klar abgegrenzt bleibt; weitere Pfade als Folgeschritt mit einer konfigurierbaren Pfadliste.

### 2. Verhalten bei `off`

- Der Worker nimmt erfasste Dateien nicht in den Commit auf, sondern stellt sie zurück (Arbeitsbaum auf den Stand der Basis).
- Aus dem Diff gegen die Basis entsteht ein Vorschlag im PR-Text, in einem Block mit Zaun.
- Vor dem Einfügen wird der Diff auf Secrets geprüft (gleiche Muster wie bei Commits).
- Größenlimit mit Kürzung und Hinweis „vollständiger Diff im Lauf-Protokoll“.
- Zaun-Schutz: Die Zaunlänge wird so gewählt, dass Backticks im Diff den Block nicht beenden.
- Meldung am Ticket und im Lauf („CI-Dateien zurückgehalten“) mit dem Hinweis, dass der Mensch den Vorschlag übernimmt.

### 3. Merge- und Reparaturläufe

- Beim Nachziehen von `main` (vgl. #447: unverändert aus `main` kommende `.quine/`-Dateien blockieren nicht) blockieren auch unverändert aus `main` kommende CI-Dateien nichts. Zurückgehalten werden nur eigene Änderungen des Agenten.
- Reparaturläufe (CI rot, Review-Befunde): dieselbe Regel. Ist die CI selbst die Ursache, meldet der Agent das als Vorschlag, statt es zu beheben.
- Konflikt in einer CI-Datei: Es gilt der Stand von `main`; der Agent schlägt die Auflösung nur vor.

### 4. Ältere Worker

Ältere Worker kennen die Einstellung nicht und würden CI-Dateien mitcommitten. Der Server verlangt daher für Projekte mit `ci.allowChanges = off` eine Mindestversion des Workers, vergibt keine Aufgaben an zu alte Worker und zeigt in der UI einen Hinweis. Die Versionsnummer wird beim Bau festgelegt (Protokollfeld oder Versions-Handshake, je nachdem, was es schon gibt) – **noch offen**.

### 5. Anleitung für Betreiber

- **GitHub:** Secrets als Environment-Secrets eines Environments, das nur für den Branch `main` freigegeben ist. Keine Repo-weiten Secrets für Workflows, die auf PR-Branches laufen.
- **GitLab:** Variablen als Protected Variables (nur geschützte Branches und Tags).
- Die Anleitung steht auch in der Projekt-Hilfe der Web-UI.
- Die Einstellung ersetzt nicht das Token-Recht „Workflows“: Das Recht möglichst weglassen.

## Bausteine

- **A** (worker, server): Einstellung mit Texten de/en, Erkennung der Pfade, Zurückhalten, Diff-Vorschlag im PR-Text mit Secret-Prüfung, Limit und Zaun, Merge- und Reparaturläufe, Mindestversion.
- **B** (web): Einstellung und Anleitung in der UI, Anzeige der Meldung am Aufgabenlauf.
- **C** (docs): Anleitung in `SPEC.md`/`ARCHITECTURE.md` und Betreiber-Doku.

## Offene Punkte für den Betreiber

1. Pfadumfang über die drei Pfade hinaus – Vorschlag: zunächst nein, Folgeschritt.
2. Werte der Einstellung – Vorschlag: nur `off` und `on`, kein Zwischenmodus.
3. Größenlimit des Vorschlags – Vorschlag: 20 KB im PR-Text, Rest im Lauf-Protokoll.
4. Verhalten ohne PR (reiner Branch) – Vorschlag: Vorschlag als Kommentar am Ticket.
5. Wer die Einstellung ändern darf – Vorschlag: wer Projekteinstellungen ändern darf (0038); die Änderung kommt ins Audit-Log.
6. Mindestversion des Workers – Zahl und Mechanismus beim Bau.

## Nicht Teil dieser Entscheidung

- Prüfen fremder Workflows im Repo.
- Rechte des Tokens selbst.
- Branch-Schutzregeln des Repos.
