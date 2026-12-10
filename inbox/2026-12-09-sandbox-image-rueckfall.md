# Vorschlag: Hinweis im Lauf, wenn die Sandbox mit veraltetem Image arbeitet

Scheitert der Neubau des Standard-Images und ein älteres Image ist vorhanden, arbeitet `create` damit weiter und warnt nur im Worker-Log
(`Neubau fehlgeschlagen, arbeite mit vorhandenem Image weiter`). Der Lauf selbst zeigt davon nichts; fehlt Chromium im alten Image,
scheitert e2e später ohne erkennbare Ursache.

Vorschlag für `packages/plugin-sdk/src/index.ts` (gesperrt, daher nur hier): am `Workspace` ein optionales Feld `notices?: string[]`,
das der Worker ins Lauf-Log übernimmt. Das Sandbox-Plugin würde dort die Warnung eintragen.
