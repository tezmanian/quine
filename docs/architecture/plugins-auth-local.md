# plugins/auth-local

`LocalAuthProvider` (`AuthProvider`, Kennung `local`, `kind: "form"`, Entscheidung 0023): liefert nur das Formular (Felder `login` und `password`). `complete` ruft `ctx.credentials.verify` und gibt `{ provider: "local", subject: <userId>, login, name }` zurück, sonst den Fehler „Benutzer oder Passwort falsch“. Ohne `ctx.credentials` schlägt die Fabrik mit klarer Meldung fehl. Keine Secrets, kein Netz, keine Abhängigkeit außer `@quine/plugin-sdk`. Das Plugin ist nur aktiv, wenn es in `plugins.json` mit `enabled: true` steht (Standard aus).
