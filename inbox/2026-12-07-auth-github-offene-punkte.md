# Anmeldung, Teil 3 (`plugins/auth-github`): Vorschläge und offene Punkte

Stand: 2026-12-07.

## A. Vorschlag: Rollen statt `approvers`/`requesters` im Ticket-Annahme-Plugin (nicht umgesetzt)

Heute entscheiden `approvers`/`requesters` (Listen von GitHub-Logins im Tracker-Plugin, Entscheidung 0018), wer per Label freigeben oder anfordern darf. Wer sich mit GitHub anmeldet, hat seinen Login an der Identität (`user_identities`, `provider = github`, Feld `login`). Damit lässt sich später ersetzen:

1. Der Server löst den Label-Autor über `findIdentity("github", …)` bzw. über den Login in `user_identities` zu einem Benutzer auf.
2. Es darf freigeben/anfordern, wer einen Benutzer mit Rolle `member` oder `admin` und verknüpftem GitHub-Login hat; `viewer` und gesperrte Benutzer nicht.
3. Bis dahin (und für Logins ohne Benutzer) gilt als Rückfall weiter `approvers`/`requesters`; `approval.by` bleibt `github:<login>` oder wird zur Benutzer-ID.
4. Migration: Beim Einschalten bleiben die Listen gültig; eine Einstellung „nur Rollen“ schaltet sie ab. Eine Übersicht in der Web-UI könnte Einträge der Liste ohne Benutzer anzeigen.

Offene Fragen: Umbenannte Logins finden den Benutzer nur über `subject` (die ID), das Label liefert aber nur den Login; die aktuelle ID müsste bei GitHub nachgefragt werden. Bots/Apps als Label-Autor haben keinen Benutzer. Rolle je Projekt statt global?

## B. Weitere offene Punkte

1. **Login aktualisieren?** Wird `login` an der gespeicherten Identität bei jedem Login aktualisiert? Das Plugin liefert immer den aktuellen Login; der Server entscheidet.
2. **Kein Widerruf** des GitHub-Tokens: Es wird nur verworfen (nie gespeichert), aber nicht per `DELETE /applications/{client_id}/token` widerrufen. Das Token bliebe bei GitHub bis zum Widerruf durch den Benutzer gültig. Best-Effort-Widerruf wäre ein zusätzlicher Aufruf (Basic-Auth mit Client-Secret).
3. **Organisationen mit Zugriffsbeschränkung für OAuth Apps:** Ohne Freigabe durch einen Owner fehlt die Organisation in `groups` (ohne Fehlermeldung). In der README beschrieben; echtes Verhalten erst über `VERIFIED.md`.
4. **Öffentliche Mitgliedschaften:** Ohne Freigabe von `read:org` sähe man nur öffentliche Mitgliedschaften; deshalb wird `read:org` bei `allowedGroups` angefordert.
5. **PKCE-Verifier hängt am Client-Secret:** Ein Wechsel des Secrets macht laufende Anmeldungen ungültig (gewollt, State läuft nach 10 Minuten ab). Ob GitHub den Verifier bei OAuth Apps tatsächlich prüft, belegt erst der echte Login.
6. **GitHub-Teams** sind bewusst nicht in `groups` (nur Organisationen).
7. **`AuthError`** gibt es im SDK nicht; die Klasse lebt im Plugin (wie `ScmError`). Der Server macht aus jedem Fehler ohnehin 401.
8. **`allowedUsers`/`allowedGroups`** stehen im `configSchema`, damit der Host die Konfiguration annimmt; ausgewertet werden sie vom Server. Das Plugin liest `allowedGroups` nur, um `read:org` anzufordern.
