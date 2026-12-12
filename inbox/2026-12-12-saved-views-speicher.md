# Gespeicherte Ansichten: Speicher je Benutzer

Das Plugin-SDK (`packages/plugin-sdk/src/index.ts`) kennt keinen Speicher je Benutzer für Oberflächen-Einstellungen. Wie bei den API-Tokens
(`inbox/2026-12-10-mcp-token-speicher.md`) liegen die gespeicherten Ansichten deshalb in `<dataDir>/saved-views.json` (nur der Server schreibt,
atomar). Sie sind nicht transaktional mit der Datenbank und bewusst nicht Teil von Export/Import. Vorschlag für später: ein
`StorageProvider.userPrefs`-Interface im SDK.
