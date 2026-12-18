# Vorschlag: SCM-Zugangsdaten je Job für Plugins im Worker (zu Entscheidung 0051)

Stand: 2026-12-18 · Vorschlag, keine Änderung am SDK.

SCM-Plugins lesen ihr Token über `deps.secrets` (`SecretSource`), die der `PluginHost` im Worker einmal beim Start aus der `.env` bekommt (`startup.ts`, `envSecretSource(env)`). Für Entscheidung 0051 (SCM-Token je Job vom Server, nur Repo des Jobs) braucht das Plugin einen Wert, der je Job wechselt.

Zu prüfen, ohne das SDK zu ändern:

1. Worker-seitig: Eine `SecretSource` des Hosts, die zuerst den Wert des laufenden Jobs (nur im Speicher) und erst danach `.env` liefert. Das ginge ohne SDK-Änderung, wenn die Plugins das Token bei jedem Aufruf neu über `deps.secrets` lesen und nicht beim Laden zwischenspeichern. Zu lesen: `plugins/scm-github`, `scm-gitea`, `scm-gitlab` (`provider.ts`, `TOKEN_SECRET`).
2. Falls Plugins das Token beim Laden festhalten (z. B. Octokit-Instanz): Vorschlag für eine additive SDK-Änderung, z. B. ein optionales Feld `credentials` am Aufrufkontext der `ScmProvider`-Methoden. Erst nach Freigabe durch den Betreiber.

Das SDK bleibt bis dahin unverändert.
