# Prompts je Rolle (Entscheidung 0029, Baustein A): offene Punkte

Umgesetzt ist der Baustein A wie beschrieben. Folgende Punkte waren in der Aufgabe offen und sind hier als Annahme umgesetzt; bitte bestätigen oder ändern.

## 1. Wo liegt der Verlauf von Einstellungsänderungen?

Es gab bisher keinen Verlauf für Einstellungen. Annahme: eine eigene Datei `<QUINE_DATA_DIR>/settings-history.json` (`SettingsHistory`, nur der Server schreibt, atomar, je Projekt die letzten 200 Einträge), gelesen über `GET /api/projects/:id/settings/history` (viewer).

- Protokolliert werden nur Änderungen an `prompts.*` und nur echte Änderungen (Wert vorher ≠ nachher). Gespeichert sind Schlüssel, Aktion (`set`/`reset`), Länge, Benutzer (Anzeigename, ID), Zeit – **nicht der Text** (Prompts können Secrets enthalten, wenn Menschen sie dort eintragen).
- Frage: Soll der Verlauf für alle Registerwerte gelten (dann mit alt/neu-Wert nur für unkritische Typen)? Soll er in Export/Import (0024) mit? Heute: nein.

## 2. Inhalt des Repo-Teils in der Web-UI

Der Server liest das Repo nicht selbst; nur der Worker (Klon auf dem Host). Die Web-UI zeigt den Repo-Teil deshalb nur als Pfad `.quine/prompts/<rolle>.md` mit Link (`<repoUrl>/blob/HEAD/…`, nur bei http(s)-URL) und dem Hinweis „wirksam beim nächsten Lauf aus dem Standard-Branch“.

- Frage: Soll der Server den Inhalt über das SCM-Plugin holen (neue Methode im SDK; `packages/plugin-sdk/src/index.ts` darf ich nicht ändern) oder soll der Worker den zuletzt gelesenen Stand melden (z. B. im `complete` oder per `POST /worker/settings`)?

## 3. Wie kommt der feste Rahmen in die Web-UI?

Der Rahmen steckt in den Prompt-Funktionen des Workers (`apps/worker/src/prompts.ts`); Server und Web haben ihn nicht. Die Web-UI zeigt je Rolle eine **Zusammenfassung** als Meldungstext (`prompts.frame.<rolle>` in `de.json`/`en.json`), nicht den wörtlichen Rahmen. Das kann vom Worker-Code abweichen, wenn dieser sich ändert.

- Frage: Soll der Worker den Rahmen je Rolle (ohne Aufgabenteile) beim Start melden, damit die Web-UI den echten Text zeigt, oder genügt die Zusammenfassung?

## Weitere Hinweise

- **Hinweis bei fehlender Datei:** Die Aufgabe verlangt einen Hinweis im Live-Log auch bei fehlender Datei. Das ist der Normalfall (die Datei ist optional) und erzeugt eine Zeile „Prompts: … fehlt im Standard-Branch …“ je Job. Wenn das stört: nur bei zu großer oder unlesbarer Datei melden.
- **Kein Host-Klon (`hostPath` fehlt):** Dann gilt nur der Einstellungs-Teil, mit Hinweis im Live-Log.
