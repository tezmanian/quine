# Vorschlag: Nachtrag zu SPEC.md, ARCHITECTURE.md (Abschnitt Auth) und Entscheidung 0023

Diese Dateien schreibt der Agent nur auf Anweisung. Vorschlag für den Nachtrag:

- Ein auth-Plugin wird beim Start nur **wirksam**, wenn es mindestens einen aktiven Admin (`role=admin`, nicht gesperrt) gibt oder `QUINE_BOOTSTRAP_ADMIN` gesetzt ist. Sonst bleibt `QUINE_WEB_PASSWORD` gültig; Log und Plugin-Seite melden „eingeschaltet, aber noch kein Admin“ (`PluginSummary.authStatus`). Das gilt für alle auth-Plugins (auch auth-github: ohne aktiven Admin wird es zurückgestuft).
- `POST /api/plugins/@quine/plugin-auth-local/first-admin` (Recht `configurePlugins`) legt den ersten Admin mit eigenem Passwort an (kein Einmalpasswort, kein `mustChange`). Nur ohne wirksames auth-Plugin und solange es **keinen** Benutzer gibt; Prüfung und Anlage in einer Transaktion. Wirksam wird das Plugin nach einem Neustart.
- Die Web-UI legt den Admin beim Einschalten von auth-local in derselben Aktion an, bevor die Konfiguration gespeichert wird.

Offener Punkt: Gibt es nur Nicht-Admins oder gesperrte Benutzer, bleibt das Plugin unwirksam, und der Endpunkt lehnt ab (strenge Freigabe „nur ohne Benutzer“). Dann hilft nur der Weg über die Konsole/Datenbank. Soll der Endpunkt stattdessen „kein aktiver Admin“ genügen lassen?
