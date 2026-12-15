# Frage: Wie kommen Teams-Aktivitäten zu Quine? (Entscheidung 0042, Baustein D)

**Problem:** Das Bot Framework liefert Aktivitäten für Teams per HTTPS-POST an eine öffentlich erreichbare Nachrichten-Adresse. Es gibt kein long polling (wie bei Telegram) und keinen Socket Mode (wie bei Slack); Direct Line gilt nicht für Teams-Kanäle. Der Server hat keine Eingangsroute für Plugins. Ohne Entscheidung kann `plugins/chat-teams` nichts empfangen; gebaut ist nur der Teil ohne Netzzugang nach innen (`TeamsChat.ingest`).

**Optionen**

a. **Öffentliche HTTPS-Adresse des Servers** mit neuer Route (z. B. `POST /api/chat/teams/messages`, ohne Sitzung, Authentisierung allein über das Bearer-Token der Aktivität, das `ingest` prüft). Einfach, aber der Server (oder ein Reverse-Proxy nur für diesen Pfad) ist aus dem Internet erreichbar.
b. **Relay/Tunnel:** kleiner Weiterleiter in einer DMZ, der Aktivitäten annimmt und Quine abfragen lässt (Quine bleibt intern). Eine neue externe Komponente mit eigenem Betrieb.
c. **Microsoft Graph abfragen statt Bot:** keine öffentliche Adresse, braucht aber Admin-Zustimmung und geschützte Berechtigungen (Chat-Nachrichten lesen) und kennt keine Buttons.

**Empfehlung:** (a), wenn der Betreiber einen Pfad nach außen freigeben darf; sonst (b). Die Entscheidung liegt beim Betreiber.

**Bedarf bei (a)/(b):** eine Eingangsroute im Server, die `ingest(activity, Authorization-Header)` des Plugins ruft (Antwort 200 bei `ok`/`ignored`, 401 bei `unauthorized`, 5xx bei Fehler des Empfängers, damit das Bot Framework erneut zustellt). Das Plugin hat dafür keinen SDK-Haken: Die Route müsste wie `chat-extensions.ts` ein Gesprächs-Erweiterungs-Merkmal (z. B. optionales `ingest`) nutzen. Vorschlag für das SDK: optionales `ChatInbound`-Eingangsmerkmal in der Gesprächs-Erweiterung, **ohne** `packages/plugin-sdk/src/index.ts` zu ändern, solange der Betreiber nichts freigibt.

**Weitere offene Punkte:** Registrierung des Bots (App-ID, Secret, Mandant) und Teams-App-Manifest durch den Betreiber; der Verlauf ist nach einem Neustart leer (`listReplies` kennt nur gesehene Nachrichten); Bot-Framework-Details sind ohne Netzzugang nicht gegen echte Teams-Antworten geprüft.
