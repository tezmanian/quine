# Entscheidung 0017: Anmeldung und Betrieb auf einem Server

Stand: 2026-12-07 · freigegeben durch den Betreiber. Anlass: Quine soll für ein kleines Team auf einem eigenen Server laufen (Proxmox-LXC mit Docker auf einem HP Thin Client, zunächst nur im internen Netz, später hinter Traefik oder Caddy mit HTTPS). Codex und Gemini (Phase 3) werden dafür nach hinten geschoben.

Bisher gibt es nur ein gemeinsames Passwort für die Web-UI (`QUINE_WEB_PASSWORD`, Entscheidung 0014, Punkt 2). Das bleibt als einfachste Stufe erhalten, reicht für ein Team aber nicht: Man sieht nicht, wer eine Aufgabe angelegt oder einen Plan freigegeben hat, und man kann niemandem den Zugang einzeln entziehen.

## Reihenfolge

Ein Baustein je Pull Request, in dieser Reihenfolge:

1. **Deployment** (`deploy/`): Docker Compose für Server, Web und Worker. Funktioniert sofort mit dem vorhandenen Passwort, im internen Netz.
2. **Benutzer, Sitzungen, Rollen im Server** und der neue Erweiterungspunkt `auth` im SDK.
3. **Plugin `plugins/auth-github`:** Login mit GitHub.
4. **Web-UI:** Login-Seite mit den Anbietern, Benutzermenü, Rollen in der Oberfläche, Verwaltung der Benutzer für Admins.
5. Später: `plugins/auth-local` (eigene Benutzer mit Passwort), `plugins/auth-oidc` (Authentik, Keycloak …). Der Erweiterungspunkt aus Schritt 2 muss beide tragen, ohne dass sich das SDK noch einmal ändert.

## 1. Deployment

- `deploy/docker-compose.yml` mit den Diensten `server`, `web`, `worker`; ein gemeinsames Image aus dem Monorepo (`deploy/Dockerfile`, mehrstufig, `pnpm install --frozen-lockfile`, `pnpm -r build`, Laufzeit ohne Dev-Abhängigkeiten, Node 24, läuft nicht als root). Das Sandbox-Image (`quine-sandbox`) baut der Worker wie bisher selbst.
- **Datenbank und Daten** in einem Volume (`/data` im Container, `QUINE_DATA_DIR`). Nur der Server schreibt in die Datenbank; Web und Worker bekommen das Volume nicht.
- **Worker und Docker:** Der Worker spricht über `/var/run/docker.sock` mit dem Docker des Hosts. Weil die Sandbox den Klon mit `docker run -v <hostPath>:…` einhängt, muss das Arbeitsverzeichnis **im Worker-Container unter demselben Pfad liegen wie auf dem Host** (z. B. `/srv/quine/work:/srv/quine/work`, `QUINE_WORK_DIR=/srv/quine/work`). Der Worker prüft das beim Start: Er legt eine Datei im Arbeitsverzeichnis an, hängt das Verzeichnis in einen kurzen Test-Container und bricht mit klarer deutscher Meldung ab, wenn die Datei dort fehlt.
- Zugriff auf den Docker-Socket ist praktisch root auf dem Host. Das steht in der Anleitung; die Sandbox-Grenzen (Egress-Proxy, keine Rechte, Limits) gelten unverändert.
- **Netz:** Nur `web` wird nach außen veröffentlicht (Standard `3000`). `server` ist nur im Compose-Netz erreichbar, bis auf den WebSocket `/events`: Den erreicht der Browser über `QUINE_SERVER_PUBLIC_URL`. Wer keinen zweiten Port freigeben will, nimmt später den Reverse-Proxy (ein Host, `/events` an den Server). Beide Varianten stehen in der Anleitung.
- **Secrets** aus einer Datei `deploy/.env` (nicht im Repo, `.env*` steht schon in `.gitignore`), Vorlage `deploy/.env.example` ohne Werte. `QUINE_WORKER_TOKEN` und `QUINE_UI_TOKEN` sind Pflicht; fehlen sie, startet der Server nicht.
- **Kleine Rechner:** Die Vorlage setzt die Sandbox-Limits über `worker-plugins.json` niedriger (`"memory": "4g", "cpus": "2"`), mit Hinweis, wie man sie anpasst. `clampCpus` begrenzt ohnehin auf die CPUs von Docker.
- **Proxmox-LXC:** Die Anleitung nennt die nötigen Optionen für Docker im Container (`nesting=1`, `keyctl=1`) und empfiehlt einen unprivilegierten Container.
- **HTTP im internen Netz:** Ohne HTTPS ist das Cookie nicht `Secure`. Das ist im internen Netz akzeptiert; die Anleitung sagt deutlich, dass Quine nie ohne HTTPS ins Internet gehört.
- `docs/betrieb.md`: Installation, Update (`git pull`, `docker compose build`, `docker compose up -d`), Sicherung (SQLite mit `sqlite3 .backup` oder Volume-Kopie bei gestopptem Server), Logs, Beispiel für Caddy und Traefik als Ausblick.
- Tests: ein Skript in der CI, das `docker compose config` prüft und das Image baut. Ein echter Start auf dem Server wird von Hand belegt (`deploy/VERIFIED.md`).

## 2. Benutzer, Sitzungen, Rollen (Server und SDK)

**Grundsatz:** Der Server verwaltet Benutzer, Sitzungen und Rechte selbst. Ein `auth`-Plugin bestätigt nur, **wer** jemand ist. So bleibt alles, was in die Datenbank schreibt, im Server, und GitHub, eigene Passwörter und OIDC sind austauschbar.

**SDK-Änderung (hiermit freigegeben):** `ExtensionPoint` bekommt `"auth"`, dazu:

```ts
export interface ExternalIdentity {
  provider: string;        // Kennung des Plugins, z. B. "github"
  subject: string;         // stabile ID beim Anbieter (bei GitHub die numerische Benutzer-ID, nie der Login-Name)
  login?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  groups?: string[];       // z. B. GitHub-Organisationen/Teams oder OIDC-Gruppen, für Freigaberegeln
}

export type AuthStartResult =
  | { kind: "redirect"; url: string; state: string }   // GitHub, OIDC
  | { kind: "form"; fields: { name: string; label: string; type: "text" | "password" }[] }; // auth-local

export interface AuthProvider {
  id: string;
  displayName: string;     // Text auf dem Login-Knopf
  start(opts: { callbackUrl: string }): Promise<AuthStartResult>;
  /** Redirect: Parameter des Rückrufs (code, state …). Formular: die eingegebenen Felder. */
  complete(input: Record<string, string>, opts: { callbackUrl: string; expectedState?: string }): Promise<ExternalIdentity>;
}
```

`complete` wirft bei jedem Fehler einen `AuthError` mit deutscher Meldung ohne Secrets. Ein Plugin speichert nichts selbst; `auth-local` bekommt dafür später einen eigenen, im Server umgesetzten Zugang zu Passwort-Hashes (eigene Entscheidung, nicht Teil dieses Schritts).

**Datenbank (Migration):**

- `users`: `id`, `displayName`, `role` (`admin` | `member` | `viewer`), `disabled`, `createdAt`, `lastLoginAt`.
- `user_identities`: `provider`, `subject` (zusammen eindeutig), `userId`, `login`, `email`, `avatarUrl`.
- `sessions`: `id`, **SHA-256 des Tokens** (nie das Token selbst), `userId`, `createdAt`, `expiresAt`, `lastSeenAt`. Laufzeit 7 Tage, gleitend erneuert, höchstens 30 Tage.
- `auth_states`: `state`, `provider`, `expiresAt` (10 Minuten, einmal nutzbar), gegen CSRF beim Rückruf.

**Wer darf rein:**

- Pro `auth`-Plugin in dessen Konfiguration: `allowedUsers` (Login-Namen) und/oder `allowedGroups` (z. B. GitHub-Organisationen). Ist beides leer, kommt niemand rein (sicherer Standard), außer beim ersten Start (unten).
- **Erster Admin:** Gibt es noch keinen Benutzer, wird der erste erfolgreich angemeldete Benutzer, dessen Login in `QUINE_BOOTSTRAP_ADMIN` steht, Admin. Ohne diese Variable und ohne Benutzer startet die Anmeldung nicht und sagt, warum.
- Neue Benutzer bekommen die Rolle aus `QUINE_DEFAULT_ROLE` (Standard `viewer`). Admins ändern Rollen und sperren Benutzer; gesperrte Benutzer verlieren sofort alle Sitzungen.

**Rollen:**

| Aktion | viewer | member | admin |
|---|---|---|---|
| Board, Aufgaben, Läufe, Logs ansehen | ja | ja | ja |
| Aufgaben anlegen, kommentieren, abbrechen | – | ja | ja |
| Pläne freigeben oder ablehnen, Wiederholen | – | ja | ja |
| Projekte und Plugin-Konfiguration ändern, Benutzer verwalten | – | – | ja |

Der Server prüft die Rolle bei jedem Aufruf, nicht nur die UI.

**API und Weg der Anmeldung:**

- Die Web-UI bleibt der einzige Weg des Browsers zum Server (Entscheidung 0013). Sie ruft den Server mit `QUINE_UI_TOKEN` **und** dem Sitzungstoken des Benutzers auf (`X-Quine-Session`). Ohne gültige Sitzung antworten alle Benutzer-Routen mit 401; Skripte mit nur dem UI-Token bekommen die Rolle `admin` und erscheinen im Verlauf als `system`.
- `GET /api/auth/providers` → Liste `{ id, displayName, kind }`.
- `POST /api/auth/:provider/start` `{ callbackUrl }` → Ergebnis von `start`; den `state` merkt sich der Server.
- `POST /api/auth/:provider/complete` `{ input, callbackUrl }` → prüft `state`, ruft `complete`, prüft die Freigaberegeln, legt Benutzer und Identität an oder findet sie, liefert `{ sessionToken, expiresAt, user }`.
- `GET /api/me`, `POST /api/auth/logout` (löscht die Sitzung), `GET/PATCH /api/users` (nur admin).
- Die Web-UI legt das Sitzungstoken in ein Cookie (`HttpOnly`, `SameSite=Lax`, weil der Rückruf von GitHub eine Navigation von außen ist; `Secure` bei HTTPS). Der Rückruf-Pfad ist `/auth/callback/<provider>` der Web-UI.
- **Wer war das:** Aufgaben bekommen `createdBy`, Freigaben und Ablehnungen `decidedBy` (Benutzer-ID oder `system`). Die Ereignisse tragen den Anzeigenamen.
- **Verhältnis zum gemeinsamen Passwort:** Ist mindestens ein `auth`-Plugin aktiv, ist `QUINE_WEB_PASSWORD` abgeschaltet (die Web-UI meldet es beim Start, falls es noch gesetzt ist). Ohne `auth`-Plugin bleibt alles wie bisher.
- Fehlversuche werden wie bisher zunehmend verzögert; Meldungen nennen nie Tokens, Codes oder Secrets.

**Nachtrag (2026-12-07, vom Betreiber freigegeben, SDK):** `AuthStore` bekommt `deleteSession(id)` (Abmelden löscht die Sitzung) und `deleteExpired(now)` (abgelaufene Sitzungen und States, stündlich vom Server gerufen). `AuthProvider` bekommt das Pflichtfeld `kind: "redirect" | "form"` (ohne Nebenwirkung, gleich dem `kind` aus `start`); der Probeaufruf von `start` beim Auflisten der Anbieter und `kind: null` entfallen. Der Server prüft das Feld beim Laden des Plugins. Weitere Folgen: `/events` ist an die Sitzung gebunden (Close-Code 4401), Fehlversuche zählen auch je Benutzername und Identität (nur Verzögerung), `X-Forwarded-For` gilt nur mit `QUINE_TRUST_PROXY=1`.

**Nachtrag 2026-12-07 (Aufgabe #31, vom Betreiber freigegeben, SDK):** Für den Speicher bekommt das SDK `AuthStore` (Benutzer, Identitäten, Sitzungen, Login-States), `StorageProvider.auth?` (optional; Speicher ohne `auth` erlauben keine Anmeldung) und `Task.createdBy?`. `AuthError` gehört nicht in `packages/core`; das Plugin wirft eigene Fehler, der Server übersetzt sie. `decidedBy` ist kein neues Feld: Wer einen Plan freigegeben oder abgelehnt hat, steht weiter in `Plan.approval.by`.

## 3. `plugins/auth-github`

- GitHub **OAuth App** (nicht GitHub App), Web-Flow mit `state` und PKCE. Scope nur `read:user`; mit `allowedGroups` zusätzlich `read:org`, um die Mitgliedschaft in Organisationen zu prüfen.
- Funktioniert im internen Netz: Der Rückruf ist eine Weiterleitung im Browser, GitHub muss die Adresse nicht erreichen (z. B. `http://quine.lan:3000/auth/callback/github`). Der Server braucht nur ausgehenden Zugang zu `github.com` und `api.github.com`, den er schon hat.
- Rechte laut Manifest: `network: ["github.com", "api.github.com"]`, `secrets: ["GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET"]`. Das ist eine eigene OAuth App, **nicht** das `GITHUB_TOKEN` der Repos.
- `subject` ist die numerische GitHub-ID (ein umbenannter Login bleibt derselbe Benutzer). Das Access-Token von GitHub wird nach der Prüfung verworfen, nie gespeichert.
- Tests mit msw wie bei `scm-github` (inklusive Proxy-Schutz), echter Login von Hand belegt in `VERIFIED.md`.

## 4. Web-UI

_Umgesetzt (Teil 4): siehe ARCHITECTURE.md, Abschnitt apps/web, und `inbox/2026-12-07-auth-web-offene-punkte.md`._

- `/login` zeigt je Anbieter einen Knopf (bei `form` ein Formular), danach zurück zur ursprünglichen Seite (nur relative Pfade).
- Kopfzeile mit Avatar, Name, Rolle, Abmelden. Knöpfe, die die Rolle nicht erlaubt, sind ausgeblendet (der Server prüft trotzdem).
- `/admin/users`: Liste, Rolle ändern, sperren.
- Playwright: Login über einen Test-Anbieter, der nur in Tests geladen wird.

## Offen (eigene Entscheidungen später)

- `auth-local` mit Passwort-Hashes (argon2id), Passwort ändern, ggf. TOTP.
- `auth-oidc` mit Discovery, Gruppen aus Claims.
- Rechte pro Projekt statt global.
