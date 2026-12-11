# Zeitzone im Benutzerprofil?

Das Ticket nennt als Quelle der Zeitzone auch eine Einstellung im Benutzerprofil. Umgesetzt ist: Browser-Cookie `quine-tz` → `QUINE_TIMEZONE` → UTC. Ein Profilfeld bräuchte eine Schema-Änderung im Server (Benutzer-Tabelle, API, Anmeldung). Soll das ein eigenes Ticket werden? Dann hätte die Profil-Zone Vorrang vor dem Cookie.
