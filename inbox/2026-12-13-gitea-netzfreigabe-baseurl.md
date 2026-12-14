# Netzfreigabe für `baseUrl` (Entscheidung 0041, Baustein A)

`permissions.network` im Manifest ist statisch (nur Hostnamen), die Gitea-Adresse steht aber in der Konfiguration (`baseUrl` in plugins.json, nur Admins). Die beiden Gitea-Plugins tragen deshalb `network: []` ein.

**Umgesetzt:**

- Server: `ScmRegistry.checkRepo` (Projekt anlegen, Repo-Prüfung) lässt zusätzlich zu `permissions.network` genau den Host samt Port aus der `baseUrl` des Plugins zu, wenn das `configSchema` ein Feld `baseUrl` kennt und die Adresse https ist. Keine Wildcards, keine Subdomains, kein http. Ohne `baseUrl` bleibt es abgelehnt. **Mögliche Abweichung von Entscheidung 0011** (Host-Allowlist nur aus dem Manifest): bitte als Betreiber bestätigen.
- Plugin: Alle Anfragen gehen nur an den Host aus `baseUrl` (die URL wird nur daraus gebaut), Weiterleitungen werden nie verfolgt, `repoUrl` muss zu `baseUrl` passen, `http` nur für `localhost`, TLS-Prüfung immer an.

**Offener Vorschlag (nicht umgesetzt, Plugin-Host liegt außerhalb des Scopes):** Der Plugin-Host erzwingt die Netzliste für Server-Plugins weiterhin nicht. Er könnte `isHostAllowed` um den Host aus einem markierten Konfigurationsfeld ergänzen, etwa `"x-quine-network-from": ["baseUrl"]` im `configSchema`; dann stünde die Freigabe auch in der Plugin-Ansicht (#386), und ein späterer Erzwinger (Entscheidung 0011) würde sie kennen. Bitte entscheiden, ob gewünscht.
