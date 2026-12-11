# Veraltete PRs: SDK-Methode und Verhalten bei `merge.updateBranch = off`

## Vorschlag für das SDK (`packages/plugin-sdk/src/index.ts`, nicht geändert)

`staleness(repoUrl, number)` ist bisher ein Zusatz des GitHub-Plugins außerhalb des SDK (Duck-Typing, wie `commitsBehindBase`):

```ts
staleness?(repoUrl: string, number: number): Promise<{ headSha: string; behindBy: number; prFiles: string[]; mainFiles: string[]; truncated?: boolean }>;
```

`prFiles` = Dateien des PR seit der Merge-Basis, `mainFiles` = Dateien des Standard-Branchs seit dieser Basis (Umbenennungen mit altem und neuem Pfad), `truncated` = eine Liste war abgeschnitten (GitHub: höchstens 300 Dateien). Bitte als optionale Methode von `ScmProvider` aufnehmen und `commitsBehindBase` darin aufgehen lassen.

## Frage: `merge.updateBranch = off` und `merge.auto`

Entscheidung im Code: Bei `off` stellt Quine nichts ein; der Auto-Merge wartet aber weiter mit Blocker `stale-off`, solange der PR hinter dem Standard-Branch liegt, weil Auto-Merge ohne Aktualität riskant ist. Alternative: bei `off` gar nicht auf Aktualität prüfen. Bitte bestätigen oder ändern.

## Hinweis: Merge-Knopf in der Web-UI

Es gibt im Server keinen Merge-Pfad der Web-UI (gemergt wird nur vom Auto-Merge oder im Hoster). Die Web-UI zeigt daher nur den Hinweis „veraltet, main wird nachgezogen“ auf Karte und Aufgabenseite; `merge.auto` wartet bis zur grünen CI des neuen Kopfs.
