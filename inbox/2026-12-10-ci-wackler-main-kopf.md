# Vorschlag: Kopf des Standard-Branches für die Fremd-Prüfung der roten CI (SDK)

Aufgabe „Rote CI an fremden, wackelnden Tests nicht reparieren, sondern einmal neu starten“. `packages/plugin-sdk/src/index.ts` ist **nicht** geändert; der Server ruft die fehlende Methode per Duck-Typing auf (wie `commitsBehindBase` bei Auto-Merge).

## Was fehlt

Der Server muss prüfen, ob derselbe CI-Lauf auf dem **letzten Commit des Standard-Branches** grün ist. Vorhanden: `getCommitChecks?(repoUrl, sha)` (liefert Läufe zu einer SHA; das GitHub-Plugin lehnt Nicht-SHAs ab) und `listPullRequestFiles?`. Es fehlt die SHA des Branch-Kopfes.

## Vorschlag

```ts
/** Kopf-Commit eines Branches; ohne `branch` der Standard-Branch des Repos. */
getBranchHead?(repoUrl: string, branch?: string): Promise<{ sha: string }>;
```

Alternative: `getCommitChecks` akzeptiert zusätzlich einen Branch-Namen (`ref`). Dann entfällt die neue Methode, aber die SHA-Prüfung des GitHub-Plugins wird weicher.

Bis zur Entscheidung ruft der Server `getBranchHead` per Duck-Typing (`(scm as { getBranchHead? })`) mit `branch` weggelassen auf.

## Verhalten ohne die Methode (so umgesetzt; bitte Entscheidung zu `getBranchHead?`)

- Rote Läufe, die **nicht** zweifelsfrei fremd sind (Paket unbekannt oder geändert): bisheriges Verhalten (Neustart, dann Reparatur).
- Alle roten Läufe liegen außerhalb der geänderten Pakete (Fremd-Kandidat), aber der Main-Kopf ist unbekannt: Die Fremd-Prüfung ist nicht möglich, es gilt das bisherige Verhalten (Neustart, danach Reparatur); einmal Warnung im Log. Das heißt: Mit den echten Plugins (ohne `getBranchHead`) greift die Fremd-Prüfung erst nach der Entscheidung des Betreibers; bis dahin bleibt alles wie vor dieser Aufgabe.

## `rerunFailedChecks`

Die Aufgabe nennt `rerunFailedChecks(repoUrl, sha)`. Das ist nicht nötig: `rerunFailedChecks?(repoUrl, number)` (PR-Nummer) existiert und reicht. Es wird unverändert genutzt.

## Automatisches Ticket bei 3 Auftreten (Teil 3, optional)

Nicht umgesetzt: Das Tracker-SDK hat kein `createIssue` (siehe `inbox/2026-12-10-auto-merge.md`, Punkt 2). Die Liste „Bekannte Wackler“ (Web-UI, Projektseite; `GET /api/projects/:id/flaky-tests`) zeigt Name, erstes/letztes Auftreten und Zähler, damit Menschen daraus Tickets machen. Sobald `TrackerProvider.createIssue?` entschieden ist, kann eine Einstellung `ci.flakyTicketThreshold` (0 = aus) ergänzt werden; der Zähler dafür existiert schon.

## Zählweise

Gezählt wird einmal je Name und Fremd-Fall (rot an Paketen außerhalb des PR, main grün; auch wenn der Neustart nicht möglich war) und einmal, wenn ein eigener roter Lauf nach dem Neustart grün wurde. Ein Fremd-Fall, der nach dem Neustart grün wird, zählt nicht doppelt.

## Heuristik der Zuordnung

Roter Lauf → Paket: Pfade unter einer Paketwurzel (`ci.packageDirs`) im Lauf-Namen und im Log-Auszug sowie `pnpm --filter <name>` (Name → jede Paketwurzel mit gleichem Namen, konservativ). Nicht erkennbar = eigen. Geänderte Dateien außerhalb jedes Pakets (außer `*.md`), z. B. Lockfile oder Workflows, machen jeden roten Lauf zum eigenen.

## Stand 2026-12-11

`getBranchHead(repoUrl, branch?)` ist im GitHub-Plugin (`plugins/scm-github`) umgesetzt (ohne `branch`: Standard-Branch aus `GET /repos/{o}/{r}`, dann `GET /repos/{o}/{r}/branches/{name}`; 404 und andere Fehler werfen, der Server fällt dann auf das bisherige Verhalten zurück). Das SDK bleibt unverändert; die Entscheidung, ob die Methode ins SDK (`ScmProvider.getBranchHead?`) kommt, steht weiter aus. Ohne diese Methode im Plugin griff die Fremd-Prüfung mit dem echten Plugin nie (leere Liste „Bekannte Wackler“).
