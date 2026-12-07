# Installation und Start

Diese Anleitung bringt Quine auf einem frischen Rechner (Windows oder Linux) zum Laufen. Danach startet ein Befehl alles:
den **Server**, den **Worker** und die **Web-UI**.

> Betrieb auf einem Server (Docker Compose, Proxmox-LXC): siehe [betrieb.md](betrieb.md).

## 1. Voraussetzungen

| Was | Version | Hinweis |
| --- | --- | --- |
| Node.js | 22 oder neuer | https://nodejs.org (unter Linux z. B. über den Paketmanager oder `nvm`) |
| pnpm | 9 | `corepack enable` (liegt Node bei); dann nimmt `pnpm` die Version aus `package.json` |
| Git | 2.31 oder neuer | https://git-scm.com |
| Docker | aktuell | **Windows:** Docker Desktop (mit WSL 2), starten und warten, bis es läuft. **Linux:** Docker Engine; den eigenen Benutzer in die Gruppe `docker` aufnehmen (`sudo usermod -aG docker $USER`, danach neu anmelden) |
| Abo und Konten | | Claude-Abo (Pro oder Max) für den Agenten; GitHub-Konto mit einem Test-Repo |

Platz: Das Sandbox-Image (Node, Git, Agent-Programme) ist einige hundert MB groß und wird beim ersten Lauf gebaut
(mehrere Minuten, Internet nötig).

## 2. Installieren

```bash
git clone <Adresse dieses Repos> quine
cd quine
pnpm install
pnpm -r build
pnpm quine doctor --fix
```

`pnpm quine doctor` prüft die Einrichtung und sagt je Punkt „ok“ oder was zu tun ist:

- Node, pnpm, Git (Versionen), Docker erreichbar,
- Sandbox-Image vorhanden (oder baubar) und mit der Version von `claude`, die konfiguriert ist (`imageVersion`),
- Datenordner beschreibbar,
- die Secrets (nur „gesetzt“ oder „nicht gesetzt“, nie der Wert),
- GitHub-Token hat Zugriff auf die Repos der Projekte (und auf `--repo owner/name`),
- Ports frei (3001 Server, 3000 Web-UI),
- Build aktuell: kein `dist/` und kein `.next` ist älter als die Quellen.

`--fix` legt den Datenordner an und erzeugt `QUINE_WORKER_TOKEN` (beim ersten Mal) selbst. Alles andere muss man selbst
erledigen; der Abschnitt „Secrets“ unten sagt wie.

## 3. Datenordner und Secrets

Es gibt **einen** Datenordner und **eine** `.env`: Standard ist `data/` im Hauptverzeichnis des Repos (nicht im
Arbeitsverzeichnis; er ändert sich also nicht, wenn man aus einem anderen Ordner startet). Mit `QUINE_DATA_DIR` lässt er sich
verlegen. In `data/.env` stehen die Secrets (die Datei steht in `.gitignore` und gehört nie in ein Repo oder einen Chat):

```
QUINE_WORKER_TOKEN=…            # erzeugt „pnpm quine doctor --fix“
CLAUDE_CODE_OAUTH_TOKEN=…       # siehe unten
GITHUB_TOKEN=…                  # siehe unten
```

**Claude-Token.** Auf dem Rechner, auf dem Claude Code mit dem Abo angemeldet ist, `claude setup-token` ausführen. Das Token
ausgeben lassen und als `CLAUDE_CODE_OAUTH_TOKEN=…` in die `.env` schreiben. Es geht nur an den Worker und von dort nur an den
Agenten in der Sandbox.

**GitHub-Token.** Auf GitHub unter *Settings → Developer settings → Personal access tokens → Fine-grained tokens* ein Token
anlegen:

- *Repository access:* nur die Repos, die Quine bearbeiten soll,
- *Permissions:* **Contents: Read and write** und **Pull requests: Read and write** (*Metadata: Read* kommt von selbst dazu),
- eine Laufzeit wählen, an die man sich erinnert.

Als `GITHUB_TOKEN=…` in die `.env`. Server und Worker lesen es dort; es geht nie in die Sandbox (Git bekommt es nur als
Umgebung des einen Prozesses, der klont oder pusht).

**Repo-Einstellung.** Im Repo auf GitHub unter *Settings → General → Pull Requests* **„Automatically delete head
branches“** einschalten. Quine legt für jede Aufgabe einen Branch `quine/<Aufgabe>` an; nach dem Merge räumt GitHub ihn dann auf.

Danach noch einmal `pnpm quine doctor`: Alles sollte „ok“ sein (das Sandbox-Image darf noch „nicht gebaut“ sein).

## 4. Starten

```bash
pnpm quine
```

Das startet Server, Worker und Web-UI aus dem Build, als drei Prozesse mit gemeinsamer, farbig gekennzeichneten Ausgabe
(`[server]`, `[worker]`, `[web]`). **Strg+C** beendet alle sauber: Der Worker bricht laufende Läufe ab und entfernt ihre
Sandboxes. (Wird der Starter von außen hart beendet, räumt der Worker beim nächsten Start übrig gebliebene Sandboxes auf.)

Die Web-UI ist unter **http://localhost:3000** erreichbar, der Server unter http://127.0.0.1:3001. Beide lauschen nur auf dem
eigenen Rechner.


> **Läuft schon etwas?** `pnpm quine` prüft vor dem Start, ob die Ports frei sind und ob ein früherer Start Prozesse übrig gelassen hat. Übrig gebliebene Quine-Prozesse beendet `pnpm quine stop` (über die PID-Datei `data/quine.pids.json`).

## 5. Erstes Projekt

1. http://localhost:3000/projects öffnen.
2. *Projekt anlegen*: Name, **Adresse des Repos** (`https://github.com/<besitzer>/<repo>`; der Server lehnt andere Hosts ab),
   Repo-Plugin `@quine/plugin-scm-github`, Stufe (zum Anfang **Vorschlag** oder **Halbautomatisch**: Pläne werden von Hand
   freigegeben), parallele Läufe.
3. *Aufgabe senden*: Projekt wählen, beschreiben, was gemacht werden soll.
4. Auf der Aufgabenseite den **Plan** lesen und freigeben (oder mit Kommentar ablehnen). Das Live-Log zeigt den Agenten bei der Arbeit.
5. Nach dem Lauf steht ein **Pull Request** auf GitHub; die Aufgabe ist „In Prüfung“. Dort den Diff ansehen und mergen (oder
   in Quine „Änderungen anfordern“). Gemergt → die Aufgabe wird „Erledigt“ (Quine fragt jede Minute nach).

Einen vollständigen Probelauf mit Prüfung gibt es als Abnahme: [phase-1-abnahme.md](phase-1-abnahme.md).

**Anmeldung mit GitHub (optional):** Einrichtung der OAuth App und der Secrets in [plugins/auth-github/README.md](../plugins/auth-github/README.md).

## 6. Aktualisieren

```bash
git pull
pnpm install
pnpm -r build
pnpm quine doctor      # zeigt, wenn etwas fehlt oder ein Build veraltet ist
```

Immer neu bauen: Der Plugin-Host lädt `dist/` vor der Quelle; ein veralteter Build läuft also still weiter mit altem Code
(`doctor` meldet das als „Build aktuell“).

## 7. Betrieb hinter anderer Adresse

Standard ist alles auf `127.0.0.1`. Für Zugriff von anderen Rechnern oder hinter einem Reverse-Proxy:

| Variable | Wo | Bedeutung |
| --- | --- | --- |
| `QUINE_WEB_HOST` | Web-UI | Adresse, auf der sie lauscht (Standard `127.0.0.1`). Alles andere **verlangt `QUINE_WEB_PASSWORD`**, sonst startet sie nicht |
| `QUINE_WEB_PASSWORD` | Web-UI | Passwort für die einfache Anmeldung (Sitzungs-Cookie, 7 Tage); keine Benutzerverwaltung. Mit HTTPS betreiben (Reverse-Proxy), sonst läuft das Passwort im Klartext |
| `QUINE_WEB_PORT`, `QUINE_PORT` | | Ports von Web-UI (3000) und Server (3001) |
| `QUINE_SERVER_URL` | Web-UI, Worker | Adresse des Servers, wie diese Prozesse ihn erreichen (Standard `http://127.0.0.1:3001`) |
| `QUINE_SERVER_PUBLIC_URL` | Web-UI | Adresse des Servers, **wie der Browser sie erreicht** (für den WebSocket des Live-Logs), falls anders als `QUINE_SERVER_URL` |
| `QUINE_WEB_ORIGIN` | Server | Adresse(n) der Web-UI, **wie der Browser sie sieht**, kommagetrennt (z. B. `https://quine.example.org`); nur von dort darf der WebSocket verbinden |
| `QUINE_HOST` | Server | Adresse des Servers; alles außer lokal verlangt `QUINE_UI_TOKEN` |
| `QUINE_UI_TOKEN` | Server, Web-UI | Token, mit dem die Web-UI den Server aufruft (Pflicht bei nicht lokaler `QUINE_HOST`) |

Beispiel: Quine auf einem Heimserver, erreichbar unter `https://quine.example.org` über einen Reverse-Proxy, der zur Web-UI
(Port 3000) und für `/events` zum Server (Port 3001) weiterleitet:

```
QUINE_WEB_HOST=0.0.0.0
QUINE_WEB_PASSWORD=ein-langes-passwort
QUINE_WEB_ORIGIN=https://quine.example.org
QUINE_SERVER_PUBLIC_URL=https://quine.example.org
```

## 8. Wenn etwas nicht klappt

| Meldung | Ursache und Abhilfe |
| --- | --- |
| „Es fehlt der Build“ | `pnpm install && pnpm -r build` |
| „QUINE_WORKER_TOKEN ist nicht gesetzt“ | `pnpm quine doctor --fix` |
| Docker nicht erreichbar | Docker Desktop starten bzw. unter Linux `sudo systemctl start docker`; Benutzer in der Gruppe `docker`? |
| Worker startet nicht: „Das Sandbox-Image enthält claude …“ | Image und Konfiguration passen nicht zusammen: `docker rmi quine-sandbox:latest` (wird neu gebaut) oder `imageVersion` in `data/worker-plugins.json` anpassen |
| Projekt anlegen: „Der Host … gehört nicht zu den Netzwerk-Hosts“ | Die Adresse muss `https://github.com/<besitzer>/<repo>` sein |
| Pull Request lässt sich nicht öffnen (403/404) | Dem GitHub-Token fehlt Zugriff auf das Repo oder die Rechte (siehe Abschnitt 3); `pnpm quine doctor --repo besitzer/repo` zeigt es |
| Live-Log bleibt leer, Hinweis „Live-Verbindung fehlt“ | `QUINE_WEB_ORIGIN` (Server) und `QUINE_SERVER_PUBLIC_URL` (Web-UI) prüfen, wenn nicht alles auf `localhost` läuft |
| Port belegt | läuft Quine schon? Sonst `QUINE_PORT` bzw. `QUINE_WEB_PORT` ändern |

Daten sichern: den Ordner `data/` kopieren, während Quine nicht läuft (Datenbank `quine.db`, Verläufe unter `runs/`, `.env`).
