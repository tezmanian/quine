# Entscheidung 0023: Anmeldung mit eigenen Benutzern und Passwort (auth-local)

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: #61. Entscheidung 0017 nennt `auth-local` als spätere Stufe für Umgebungen ohne GitHub. Ein Plugin speichert nichts selbst (0017, Abschnitt 2), Passwörter brauchen aber gespeicherte Hashes.

## Grundsatz

**Der Server besitzt Passwörter, das Plugin nur das Formular.** Hashen, Speichern und Prüfen passiert im Server. Das Plugin `auth-local` liefert das Formular und ruft zum Prüfen eine schmale Schnittstelle, die nur auth-Plugins bekommen. Hashes verlassen den Server nie: nicht in Plugins, Logs, Ereignisse, API-Antworten oder Fehlermeldungen.

## SDK-Änderung (hiermit freigegeben)

```ts
export interface CredentialCheck {
  /** Prüft Login und Passwort gegen die im Server gespeicherten Daten. Unbekannt oder falsch: undefined (gleiche Antwortzeit). */
  verify(login: string, password: string): Promise<{ subject: string; login: string; name?: string; mustChange: boolean } | undefined>;
}

export interface AuthStore {
  // … wie bisher …
  credentials: Repo<UserCredential>;            // nur der Server greift darauf zu
  findCredentialByLogin(login: string): Promise<UserCredential | undefined>;
}

export interface UserCredential {
  id: Id;            // = userId
  login: string;     // eindeutig, ohne Beachtung der Groß-/Kleinschreibung gespeichert in Kleinbuchstaben
  hash: string;      // PHC-Format, siehe unten
  mustChange: boolean;
  updatedAt: IsoDate;
}
```

`PluginContext` bekommt das optionale Feld `credentials?: CredentialCheck`. Der Plugin-Host setzt es **nur** für Plugins mit `extensionPoint: "auth"` und nur, wenn der Speicher `auth` hat.

## Verfahren

- **scrypt** aus `node:crypto`, keine neue Abhängigkeit (argon2id bräuchte ein natives Modul im Image). Parameter N = 2^17, r = 8, p = 1, Salt 16 Byte, Schlüssel 32 Byte, `maxmem` passend.
- Format: `$scrypt$ln=17,r=8,p=1$<salt b64>$<hash b64>`. Ändern sich die Standard-Parameter, wird beim nächsten erfolgreichen Login neu gehasht.
- Vergleich mit `timingSafeEqual`. Unbekannter Login: Prüfung gegen einen festen Dummy-Hash, gleiche Meldung „Benutzer oder Passwort falsch“.
- Passwortregeln: mindestens 12 Zeichen, höchstens 256, keine Zwangsrotation, keine Zeichenklassen-Pflicht.
- Fehlversuche: der vorhandene Zähler je Quelle und Benutzername in `apps/server/src/auth.ts`, nur Verzögerung (bis 5 s), keine Sperre.

## Abläufe (Server-Routen, Rollen nach 0017)

- **Admin legt Benutzer an:** `POST /api/users` (admin) mit Login, Anzeigename, Rolle. Der Server erzeugt ein zufälliges Einmalpasswort (20 Zeichen) und zeigt es **einmal** in der Antwort; `mustChange = true`. Es wird nie geloggt.
- **Erster Login mit `mustChange`:** `complete` liefert die Identität, der Server legt die Sitzung an, die Web-UI schickt sofort auf „Passwort ändern“; bis dahin antworten alle anderen Routen mit 403 `password_change_required`.
- **Passwort ändern:** `POST /api/auth/local/password` (eigene Sitzung) mit altem und neuem Passwort. Danach alle **anderen** Sitzungen des Benutzers löschen.
- **Admin setzt zurück:** `POST /api/users/:id/password-reset` (admin) → neues Einmalpasswort, `mustChange = true`, alle Sitzungen des Benutzers löschen.
- Freigaberegeln `allowedUsers`/`allowedGroups` gelten wie bei GitHub; ein vom Admin angelegter Benutzer ist automatisch zugelassen.
- **Erster Admin** ohne GitHub: `QUINE_BOOTSTRAP_ADMIN=<login>` und beim ersten Start ohne Benutzer legt der Server diesen Benutzer mit Einmalpasswort an und schreibt es **einmal** auf die Konsole des Servers (nicht ins Log-File, nicht in Ereignisse).

## Plugin `auth-local`

`kind: "form"`, Felder `login` und `password`. `complete` ruft `ctx.credentials.verify` und gibt `{ provider: "local", subject: <userId>, login, name }` zurück, sonst einen eigenen Fehler „Benutzer oder Passwort falsch“. Kein Netz, keine Secrets im Manifest. Aktiv ist es dadurch immer, wenn es geladen ist (#48 zählt Secrets); deshalb wird es nur geladen, wenn es in `plugins.json` eingeschaltet ist (`enabled: true` in seiner Konfiguration, Standard aus).

## Ort im Code

Routen, Hashen und Bootstrap in `apps/server`, Tabelle und `AuthStore.credentials` im Storage-Plugin (Migration), Formular-Plugin in `plugins/auth-local`.

`packages/core` bekommt nur eine kleine Änderung im Plugin-Host (Nachtrag 2026-12-07, ersetzt „bleibt unberührt“): `PluginHostOptions.credentials?: () => CredentialCheck | undefined`. Der Host ruft sie beim Laden auf und setzt `ctx.credentials` **nur** bei `extensionPoint: "auth"`. Die Funktion ist verzögert, weil das Storage-Plugin zuerst geladen wird; der Server übergibt sie in `quine.ts`. Kein Umweg über `importModule`. Test in `packages/core`: auth-Plugin bekommt `credentials`, alle anderen nicht.

## Web-UI

Seite „Passwort ändern“ (auch für den Pflichtwechsel), in `/admin/users` „Benutzer anlegen“ und „Passwort zurücksetzen“ mit einmaliger Anzeige des Einmalpassworts zum Kopieren.

## Später

TOTP als zweiter Faktor; Passwort-vergessen per E-Mail (braucht einen Mail-Weg).
