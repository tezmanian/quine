# @quine/plugin-auth-local

Anmeldung mit eigenen Benutzern und Passwort (Erweiterungspunkt `auth`, Kennung `local`, `kind: "form"`). Entscheidung: `docs/decisions/0023-auth-local.md`.

Das Plugin liefert nur das Formular (Felder `login` und `password`). Hashen (scrypt), Speichern, Einmalpasswörter, Passwortwechsel und der Bootstrap-Admin liegen im Server (`apps/server/src/credentials.ts`); das Plugin ruft zum Prüfen `ctx.credentials.verify`. Hashes verlassen den Server nie. Keine Secrets, kein Netz, keine Abhängigkeit außer `@quine/plugin-sdk`.

## Einschalten

Das Plugin hat keine Secrets, die es aktivieren. Deshalb ist es nur aktiv, wenn es in `plugins.json` eingeschaltet ist:

```json
{ "@quine/plugin-auth-local": { "enabled": true } }
```

**Zuerst den Admin, dann das Plugin:** Ohne aktiven Admin (und ohne `QUINE_BOOTSTRAP_ADMIN`) wird das Plugin nicht wirksam, es gilt weiter `QUINE_WEB_PASSWORD`. Auf der Plugin-Seite der Web-UI legt man den ersten Admin beim Einschalten gleich mit an (Login und Passwort, mindestens 12 Zeichen).

Den ersten Admin legt sonst `QUINE_BOOTSTRAP_ADMIN=<login>` an; das Einmalpasswort steht beim Start auf der Konsole des Servers. Weitere Benutzer legt ein Admin in der Web-UI unter *Benutzer* an.

## Konfiguration

| Feld | Standard | Bedeutung |
| --- | --- | --- |
| `enabled` | `false` | Schaltet das Plugin ein. |
| `allowedUsers` | `[]` | Weitere Logins, die sich anmelden dürfen. Vom Admin angelegte Benutzer sind immer zugelassen. |
| `allowedGroups` | `[]` | Gruppen (lokale Benutzer haben keine). |

Später: TOTP und „Passwort vergessen“ (braucht einen Mail-Weg).
