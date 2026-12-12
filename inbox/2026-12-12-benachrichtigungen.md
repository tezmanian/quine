# Benachrichtigungen: offene Punkte und Annahmen

Zum Baustein „Benachrichtigungen (Webhook, ntfy, E-Mail)“.

## Entscheidung nötig

- **Vorlagen übernehmen als Maintainer:** `GET /api/notification-templates` verlangt `settings.manage` (admin), also sieht ein Maintainer die Vorlagenauswahl in der UI nicht, auch wenn `from-template` für ihn erlaubt ist. Vorschlag: lesenden Zugriff auf die Namen der Vorlagen für `maintainer` öffnen.
- **Namen der Geheimnisse:** `GET /api/secrets` ist admin-only; Maintainer tippen den Namen ohne Auswahlliste ein.

## Annahmen

- **„Braucht dich“ in der Ruhezeit:** `plan-awaiting`, `question-open` und `pr-ready` werden in der Ruhezeit nur dann sofort gesendet, wenn das Ziel `quiet.urgent` ausdrücklich setzt (Standard: nein). Sonst gehen sie in die Zusammenfassung.
- **„Lauf aufgegeben“** ist die Aufgabe in `failed` (Versuche erschöpft oder `step-failed`); ein einzelner fehlgeschlagener Versuch mit Wiederholung meldet nichts.
- **„PR bereit zum Merge“:** Es gibt kein Bus-Ereignis, daher ein Hook (`onReadyToMerge`) in `AutoMerge`. Bei Auto-Merge aus kostet das einen `getChecks`-Aufruf je Abfrage und offenem PR in `in-review` (nur wenn `mergeable` und der Hook gesetzt ist).
- **`digest` je Ziel** (im Plan genannt) entfällt: Die Zusammenfassung entsteht aus der Drosselung („+N weitere“) und der Ruhezeit.
- **ntfy** wird per JSON an den Server-Stamm veröffentlicht (nicht per Header), damit Titel mit beliebigen Zeichen funktionieren.
- **Webhook-Adressen sind immer Geheimnisse** (Slack/Discord-Adressen sind Zugangsdaten).
- **DNS-Rebinding:** Die Adressprüfung arbeitet auf Namensebene (wie bei den MCP-Servern); Namen, die erst im DNS auf private Adressen zeigen, erkennt sie nicht.
